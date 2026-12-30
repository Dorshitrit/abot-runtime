import { afterEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { agentApplicationFixture, completedAgentWork, disposeAgentApplicationFixtures } from "./support/agents-application-fixture.js";

afterEach(disposeAgentApplicationFixtures, 20_000);

const turns = [
  ["Find recent publications.", "new_session"],
  ["Create a shopping list.", "new_session"],
  ["Find another publication.", "continue_work_2"],
  ["Summarize the publications.", "recall_work_1"],
  ["Add milk to the list.", "continue_work_2"],
] as const;

for (const policy of ["execution-agent-v1","supervisor-worker-v1"] as const) {
  test(`${policy} uses only the current keys across two topics and recalls the selected results once`, {timeout:40_000}, async () => {
    const f = await agentApplicationFixture({policy});
    const gates: ChatMessage[][] = [];
    const authors: ChatMessage[][] = [];
    f.invoke.mockImplementation(async input => {
      const messages = input.messages as ChatMessage[];
      const step = turns[gates.length];
      const action = step?.[1];
      const meta = {usage:{inputTokens:6,outputTokens:4,totalTokens:10}};
      if (!input.format) {
        authors.push(messages);
        return {text:"Here is the saved summary.",meta};
      }
      gates.push(messages);
      const decision = action === "recall_work_1" ? {action} : {action,needsContext:false,publicUpdate:"Checking."};
      return {text:JSON.stringify({decision}),meta};
    });
    let index = 0;
    f.run.mockImplementation(async () => {
      const marker = "saved-result-" + ++index;
      return {...completedAgentWork,receiptId:marker,output:marker};
    });
    for (const [text] of turns) {
      await f.app.send("agent-a",{messageId:"message-"+gates.length,intent:"auto",text});
      await f.app.whenIdle();
      expect((await f.app.detail("agent-a")).mission?.status).toBe("completed");
    }
    const state = await f.store.read();
    const [first,second] = state.sessions.map(session => session.sessionId);
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toEqual(first);
    expect(state.sessions).toHaveLength(2);
    expect(state.missions.every(mission=>mission.limits===null)).toBe(true);
    expect(state.attempts.map(attempt => attempt.request.sessionId)).toEqual([first,second,first,second]);
    expect(state.attempts.map(attempt => attempt.request.assignment)).toEqual(
      turns.filter(([,action])=>!action.startsWith("recall_")).map(([request])=>request));
    expect(gates).toHaveLength(5);
    for (const [i,messages] of gates.entries()) {
      expect(messages.filter(m=>m.role==="user").map(m=>m.content)).toEqual([turns[i]![0]]);
      expect(JSON.stringify(messages)).not.toContain(first);
      expect(JSON.stringify(messages)).not.toContain(second);
      expect(JSON.stringify(messages)).not.toContain(state.missions[i]!.id);
    }
    expect(JSON.parse(gates[2]![1]!.content).sessions).toMatchObject([
      {key:"work_1",description:turns[1][0]}, {key:"work_2",description:turns[0][0]},
    ]);
    expect(authors).toHaveLength(1);
    const recall = JSON.parse(authors[0]![1]!.content);
    const saved = recall.evidence;
    expect(recall.acceptedPlan.evidenceIds).toEqual([state.attempts[0]!.id,state.attempts[2]!.id]);
    expect(saved.map((item:{text:string})=>item.text)).toEqual(["saved-result-1","saved-result-3"]);
    for (const text of ["saved-result-1","saved-result-3"]) {
      expect(JSON.stringify(authors[0]).split(text)).toHaveLength(2);
    }
    expect(state.messages.filter(m=>m.role==="assistant").map(m=>m.text)).toEqual([
      "saved-result-1","saved-result-2","saved-result-3","Here is the saved summary.","saved-result-4",
    ]);
  });
}
