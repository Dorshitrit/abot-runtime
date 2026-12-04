import { WINDOWS_FILESYSTEM_AUTHORITY } from "../../../shared/windows-file-io/authority-script.js";
import { WINDOWS_FILESYSTEM_NATIVE } from "../../../shared/windows-file-io/native-script.js";
import { WINDOWS_FILESYSTEM_PUBLICATION } from "../../../shared/windows-file-io/publication-script.js";
import { WINDOWS_FILE_READ_BYTES } from "../../../shared/windows-file-io/read-bytes-script.js";
import { WINDOWS_FILESYSTEM_STORAGE } from "../../../shared/windows-file-io/storage-script.js";
import { WINDOWS_FILESYSTEM_STREAMS } from "../../../shared/windows-file-io/streams-script.js";
import { WINDOWS_FILESYSTEM_WRITE } from "../../../shared/windows-file-io/write-script.js";
import type { DirectoryWriteInput } from "../../../shared/directory-authority/commit-file.js";
import type { WorkspaceIdentity } from "../workspace/contracts.js";
import { runWindowsFileTask } from "../workspace/windows-directory.js";

const source = [WINDOWS_FILESYSTEM_NATIVE, WINDOWS_FILESYSTEM_AUTHORITY, WINDOWS_FILE_READ_BYTES, WINDOWS_FILESYSTEM_STREAMS,
  WINDOWS_FILESYSTEM_STORAGE, WINDOWS_FILESYSTEM_PUBLICATION, WINDOWS_FILESYSTEM_WRITE, String.raw`
public static partial class AbotFilesystem {
  public static string Stage(string input) {
    var json=new JavaScriptSerializer {MaxJsonLength=8388608};
    var request=json.Deserialize<Dictionary<string,object>>(input);
    var location=request["reviewLocation"] as Dictionary<string,object>;
    if (location == null) throw new FsFault("filesystem_path_changed");
    string root=Path.GetFullPath(Text(location,"sourceRoot")).TrimEnd('\\');
    string parent=Path.GetFullPath(Text(request,"rootPath")).TrimEnd('\\');
    if (!parent.Equals(root,StringComparison.OrdinalIgnoreCase) &&
        !parent.StartsWith(root+"\\",StringComparison.OrdinalIgnoreCase)) throw new FsFault("filesystem_path_changed");
    var held=new List<SafeFileHandle>();
    try {
      // Deny delete sharing on each original project directory throughout publication.
      var dir=OpenHandle(null,NativePath(root),true,1,0x80000000,3);
      held.Add(dir);
      if (!FinalPath(dir).TrimEnd('\\').Equals(root,StringComparison.OrdinalIgnoreCase) ||
          !MatchesIdentity(Identity(dir),(Dictionary<string,object>)location["rootIdentity"])) throw new FsFault("filesystem_path_changed");
      string suffix=parent.Substring(root.Length).TrimStart('\\');
      if (suffix.Length>0) foreach(string name in suffix.Split('\\')) {
        ValidateComponent(name);
        dir=OpenHandle(dir,name,true,1,0x80000000,3);
        held.Add(dir);
      }
      if (!FinalPath(dir).TrimEnd('\\').Equals(parent,StringComparison.OrdinalIgnoreCase) ||
          !MatchesIdentity(Identity(dir),(Dictionary<string,object>)request["rootIdentity"])) throw new FsFault("filesystem_path_changed");
      if (request.ContainsKey("createChild")) {
        string name=Text(request,"createChild");
        ValidateComponent(name);
        // FILE_CREATE is exclusive. Never adopt a directory that appeared after staging.
        using (var child=OpenHandle(dir,name,true,2,0x80000000,3)) return json.Serialize(Identity(child));
      }
      return json.Serialize(CommitWrite(request));
    } finally { for(int i=held.Count-1;i>=0;--i) held[i].Dispose(); }

  }
}`].join("\n");

function runReviewTask<T>(request: object, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30_000);
  return runWindowsFileTask<T>(source, JSON.stringify(request), signal ? AbortSignal.any([signal, timeout]) : timeout);
}

export function createWindowsReviewDirectory(sourceRoot: string, rootIdentity: WorkspaceIdentity,
  parent: string, parentIdentity: WorkspaceIdentity, name: string, signal?: AbortSignal) {
  return runReviewTask<Pick<WorkspaceIdentity, "device" | "inode" | "birthtimeNs">>({
    rootPath: parent, rootIdentity: parentIdentity, reviewLocation: {sourceRoot, rootIdentity}, createChild: name,
  }, signal);
}

export async function commitWindowsReview(directory: string, identity: WorkspaceIdentity, input: DirectoryWriteInput, signal?: AbortSignal) {
  const request = {rootPath: directory, rootIdentity: identity, relativePath: input.relativePath,
    expected: input.expectedVersion, reviewLocation: input.reviewLocation, content: Buffer.from(input.content).toString("base64")};
  const result = await runReviewTask<{committed: boolean}>(request, signal);
  if (result?.committed !== true) throw new Error("sandbox_review_windows_write");
}
