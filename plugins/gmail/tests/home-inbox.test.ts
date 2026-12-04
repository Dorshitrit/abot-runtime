import { expect, it, vi } from "vitest";
import { readHomeInbox, readHomeMessage } from "../source/home-inbox.js";

type Arguments = {pageToken?:string; query?:string; threadId?:string; messageFormat?:string; view?:string};
const token = "private-test-access";
function fakeServer(reply: (name: string, args: Arguments) => Record<string, unknown>) {
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const params = JSON.parse(String(init?.body)).params;
    const data = reply(params.name, params.arguments);
    return Response.json({jsonrpc:"2.0", id:1, result:{structuredContent:data}});
  });
  return {token, signal: new AbortController().signal, assertCurrent:vi.fn(), fetchImpl};
}
function mail(id: string, hour: number, label = "INBOX") {
  return {id, sender:"Reader", subject:id, date:new Date(Date.UTC(2026,10,26,hour)).toISOString(), labelIds:[label]};
}

it("returns distinct inbox messages from multiple pages newest first, including provider unread labels", async () => {
  const thread = {id:"a",messageCount:7,messages:[mail("sent",18,"SENT")]};
  const context = fakeServer((name, args) => {
    if (name === "get_thread") {
      expect(args).toEqual({threadId:"a",messageFormat:"MINIMAL"});
      return {id:"a", messages:[mail("first",1),mail("second",2),mail("third",3),mail("sent",18,"SENT")]};
    }
    expect(args.view).toBe("THREAD_VIEW_MINIMAL");
    expect(args.query).toBe("in:inbox");
    if (!args.pageToken) return {threads:[thread], nextPageToken:"original-cursor"};
    expect(args.pageToken).toBe("original-cursor");
    return {threads:[thread,{id:"b",messages:[{...mail("fourth",4),labelIds:["INBOX","UNREAD"]}]}]};
  });
  const result = await readHomeInbox(context);
  expect(result.messages.map(item => item.id)).toEqual(["fourth","third","second","first"]);
  expect(result.messages.map(item => item.unread)).toEqual([true,false,false,false]);
  expect(result.partial).toBe(true);
  expect(context.fetchImpl).toHaveBeenCalledTimes(3);
});

it("continues across empty visible pages but bounds scans for filtered mailboxes", async () => {
  let pages = 0;
  const context = fakeServer(() => ({ nextPageToken:"p" + (++pages) }));
  expect(await readHomeInbox(context)).toEqual({ messages:[], partial:true, truncated:true });
  expect(pages).toBe(4);
});

it("preserves visible messages, counts omitted threads across pages, and returns only known positive reasons", async () => {
  const context = fakeServer((_name, args) => {
    if (args.pageToken) return {
      threads: [{ id:"thread", messages:[mail("visible",10)] }],
      omittedContent: { omittedReasonCounts: [
        {reason:"CONFIDENTIAL", omittedCount:2}, {reason:"SPAM", omittedCount:0},
        {reason:"private provider reason", omittedCount:3}, {reason:"OMISSION_REASON_UNSPECIFIED", omittedCount:1},
      ] },
    };
    return { omittedContent:{}, nextPageToken:"page-two" };
  });
  const result = await readHomeInbox(context);
  expect(result.messages.map(message => message.id)).toEqual(["visible"]);
  expect(result.omissions).toEqual({minimumCount:7, reasons:["CONFIDENTIAL"]});
});

it.each([{}, { omittedReasonCounts: [] }])("reports at least one omitted thread without inventing a reason", async (omittedContent) => {
  expect(await readHomeInbox(fakeServer(() => ({ omittedContent })))).toEqual({
    messages:[], partial:true, omissions:{minimumCount:1, reasons:[]},
  });
});

it("omits the omission report when Google supplies no evidence of filtering", async () => {
  expect(await readHomeInbox(fakeServer(() => ({})))).toEqual({messages:[], partial:true});
});

it.each([[7, 5, 7], [2, 5, 5]])("never adds overlapping broad and narrowed search totals", async (broad, narrow, expected) => {
  const headers = Array.from({length:45}, (_,i) => mail("item"+i,i));
  const thread = {id:"a",messageCount:headers.length,messages:headers};
  const context = fakeServer((_name, args) => {
    if (args.query === "in:inbox") return {threads:[thread], nextPageToken:"broad-next",
      omittedContent:{omittedReasonCounts:[{reason:"ENCRYPTED", omittedCount:broad}]}};
    if (!args.pageToken) return {omittedContent:{}, nextPageToken:"narrow-next"};
    return {omittedContent:{omittedReasonCounts:[{reason:"SPAM", omittedCount:narrow-1}]}};
  });
  const result = await readHomeInbox(context);
  expect(result.messages).toHaveLength(40);
  expect(result.truncated).toBe(true);
  expect(result.omissions).toEqual({minimumCount:expected, reasons:["ENCRYPTED","SPAM"]});
});

it("reads only the selected inbox message even in a long thread and excludes markup, attachments and other mail", async () => {
  const selected = {...mail("chosen",3),plaintextBody:"selected text", htmlBody:"forbidden-markup", attachments:["forbidden-attachment"]};
  const context = fakeServer((name, args) => {
    expect([name,args]).toEqual(["get_thread",{threadId:"long",messageFormat:"PLAIN_TEXT"}]);
    return {id:"long",messages:[...Array.from({length:10}, (_,i) => ({...mail("old"+i,1),plaintextBody:"unrelated private data"})),selected,mail("archived",0,"SENT")]};
  });
  const result = await readHomeMessage(context, "long", "chosen");
  expect(result).toMatchObject({id:"chosen",threadId:"long",body:"selected text",truncated:false});
  expect(JSON.stringify(result)).not.toMatch(/forbidden|unrelated/);
  await expect(readHomeMessage(context,"long","archived")).rejects.toMatchObject({httpStatus:404});
});
