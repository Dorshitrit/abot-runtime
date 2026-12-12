import { basename } from "node:path";
import { parentPath, type Proposal, type ReviewedFile } from "./contracts.js";
import { reviewExpectedVersion } from "./metadata.js";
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
  static SafeFileHandle HoldReviewDirectory(string root, Dictionary<string,object> rootId, string parent,
    Dictionary<string,object> parentId, List<SafeFileHandle> held, uint parentAccess) {
    if (!parent.Equals(root,StringComparison.OrdinalIgnoreCase) &&
        !parent.StartsWith(root+"\\",StringComparison.OrdinalIgnoreCase)) throw new FsFault("filesystem_path_changed");
    string suffix=parent.Substring(root.Length).TrimStart('\\');
    var dir=OpenHandle(null,NativePath(root),true,1,0x80000000u | (suffix.Length==0 ? parentAccess : 0u),3);
    held.Add(dir);
    if (!FinalPath(dir).TrimEnd('\\').Equals(root,StringComparison.OrdinalIgnoreCase) || !MatchesIdentity(Identity(dir),rootId))
      throw new FsFault("filesystem_path_changed");
    if (suffix.Length>0) {
      string[] parts=suffix.Split('\\');
      for (int i=0;i<parts.Length;i++) {
        ValidateComponent(parts[i]);
        dir=OpenHandle(dir,parts[i],true,1,0x80000000u | (i==parts.Length-1 ? parentAccess : 0u),3);
        held.Add(dir);
      }
    }
    if (!FinalPath(dir).TrimEnd('\\').Equals(parent,StringComparison.OrdinalIgnoreCase) || !MatchesIdentity(Identity(dir),parentId))
      throw new FsFault("filesystem_path_changed");
    return dir;
  }
  static void CheckRemovalSource(SafeFileHandle file, Dictionary<string,object> expected) {
    var before=Metadata(file);
    FileInfo info; Check(GetFileInformationByHandle(file,out info));
    if (info.Links!=1 || !SameMetadata(before,expected) || Convert.ToInt64(before["size"])>1048576)
      throw new FsFault("filesystem_target_changed");
    RequireReplaceableStorage(file);
    if (Digest(ReadBytes(file,0,Convert.ToInt32(before["size"])))!=Text(expected,"digest"))
      throw new FsFault("filesystem_target_changed");
  }
  public static string Stage(string input) {
    var json=new JavaScriptSerializer {MaxJsonLength=8388608};
    var request=json.Deserialize<Dictionary<string,object>>(input);
    var location=request["reviewLocation"] as Dictionary<string,object>;
    if (location == null) throw new FsFault("filesystem_path_changed");
    string root=Path.GetFullPath(Text(location,"sourceRoot")).TrimEnd('\\');
    string parent=Path.GetFullPath(Text(request,"rootPath")).TrimEnd('\\');
    var rootId=(Dictionary<string,object>)location["rootIdentity"];
    var held=new List<SafeFileHandle>();
    try {
      var dir=HoldReviewDirectory(root,rootId,parent,(Dictionary<string,object>)request["rootIdentity"],held,0);
      if (request.ContainsKey("createChild")) {
        string name=Text(request,"createChild");
        ValidateComponent(name);
        // FILE_CREATE is exclusive. Never adopt a directory that appeared after staging.
        using (var child=OpenHandle(dir,name,true,2,0x80000000,3)) return json.Serialize(Identity(child));
      }
      if (request.ContainsKey("renameFile")) {
        string name=Text(request,"relativePath"), nextName=Text(request,"destinationName");
        ValidateComponent(name); ValidateComponent(nextName);
        string path=Path.GetFullPath(Text(request,"destinationDirectory")).TrimEnd('\\');
        var next=HoldReviewDirectory(root,rootId,path,(Dictionary<string,object>)request["destinationParent"],held,2);
        using (var file=OpenHandle(dir,name,false,1,0x80030000,1)) {
          CheckRemovalSource(file,(Dictionary<string,object>)request["expected"]);
          if (!FinalPath(file).Equals(Path.Combine(parent,name),StringComparison.Ordinal))
            throw new FsFault("filesystem_path_changed");
          var expected=(Dictionary<string,object>)request["destinationExpected"];
          bool replace=Text(expected,"kind")=="file";
          if (replace) {
            // Pins the observed destination against writes. POSIX rename semantics retain the old open handle.
            using (var previous=OpenHandle(next,nextName,false,1,0x80020000,5)) {
              CheckRemovalSource(previous,expected);
              SetRelativeName(file,next,nextName,3,65);
            }
          } else {
            // FileRenameInformation with ReplaceIfExists=false also handles a casing-only rename.
            SetRelativeName(file,next,nextName,0,10);
          }
        }
        return json.Serialize(Record("committed",true));
      }
      if (request.ContainsKey("removeFile")) {
        string name=Text(request,"relativePath");
        ValidateComponent(name);
        // Hold the exact target without write or delete sharing until disposition is set.
        using (var file=OpenHandle(dir,name,false,1,0x80030000,1)) {
          CheckRemovalSource(file,(Dictionary<string,object>)request["expected"]);
          IntPtr disposition=Marshal.AllocHGlobal(1);
          try {
            Marshal.WriteByte(disposition,1);
            IoStatus status;
            CheckNt(NtSetInformationFile(file,out status,disposition,1,13));
          } finally { Marshal.FreeHGlobal(disposition); }
        }
        return json.Serialize(Record("committed",true));
      }
      return json.Serialize(CommitWrite(request));
    } catch (FsFault) {
      // Native validation and NtSetInformationFile report failure before a rename commits.
      if (!request.ContainsKey("renameFile")) throw;
      return json.Serialize(Record("committed",false));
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
    expected: input.expectedVersion, reviewLocation: input.reviewLocation, content: input.contentEncoding === "base64" ? input.content : Buffer.from(input.content).toString("base64")};
  const result = await runReviewTask<{committed: boolean}>(request, signal);
  if (result?.committed !== true) throw new Error("sandbox_review_windows_write");
}

export async function removeWindowsReviewedFile(directory: string, identity: WorkspaceIdentity, input: DirectoryWriteInput, signal?: AbortSignal) {
  const result = await runReviewTask<{committed: boolean}>({rootPath: directory, rootIdentity: identity,
    removeFile: true, relativePath: input.relativePath, expected: input.expectedVersion, reviewLocation: input.reviewLocation}, signal);
  if (result?.committed !== true) throw new Error("sandbox_review_windows_remove");
}


export async function renameWindowsReviewedFile(proposal: Proposal, sourceFile: ReviewedFile, destination: ReviewedFile, signal?: AbortSignal) {
  if (!sourceFile.original || !sourceFile.parent || !destination.parent) throw new Error("sandbox_review_windows_rename");
  const {sourceRoot, rootIdentity} = proposal;
  const result = await runReviewTask<{committed: boolean}>({renameFile: true, rootPath: parentPath(sourceRoot, sourceFile),
    rootIdentity: sourceFile.parent, reviewLocation: {sourceRoot, rootIdentity}, relativePath: basename(sourceFile.path),
    expected: reviewExpectedVersion(sourceFile.original), destinationDirectory: parentPath(sourceRoot, destination),
    destinationParent: destination.parent, destinationName: basename(destination.path),
    destinationExpected: destination.original ? reviewExpectedVersion(destination.original) : {kind: "absent"}}, signal);
  if (typeof result?.committed !== "boolean") throw new Error("sandbox_review_rename_result_unknown");
  return result.committed;
}
