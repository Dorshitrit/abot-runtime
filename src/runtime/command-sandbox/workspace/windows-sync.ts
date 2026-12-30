import { WINDOWS_FILESYSTEM_AUTHORITY } from "../../../shared/windows-file-io/authority-script.js";
import { WINDOWS_FILESYSTEM_NATIVE } from "../../../shared/windows-file-io/native-script.js";
import { WINDOWS_FILESYSTEM_PUBLICATION } from "../../../shared/windows-file-io/publication-script.js";
import { WINDOWS_FILE_READ_BYTES } from "../../../shared/windows-file-io/read-bytes-script.js";
import { relativeName } from "../bridge/changes.js";
import type { WorkspaceIdentity } from "./contracts.js";
import { runWindowsFileTask } from "./windows-directory.js";

// Deny delete sharing on the directory chain until the leaf operation completes.
const source = [WINDOWS_FILESYSTEM_NATIVE, WINDOWS_FILESYSTEM_AUTHORITY, WINDOWS_FILESYSTEM_PUBLICATION, WINDOWS_FILE_READ_BYTES, String.raw`
public static partial class AbotFilesystem {
  static bool MatchesOriginal(SafeFileHandle file, Dictionary<string,object> expected) {
    var before=Metadata(file);
    if(!MatchesIdentity(Identity(file),expected) || !SameMetadata(before,expected)) return false;
    byte[] data=ReadBytes(file,0,Convert.ToInt32(before["size"]));
    long offset;
    Check(SetFilePointerEx(file,0,out offset,0));
    if(offset!=0 || !SameMetadata(before,Metadata(file))) return false;
    using(var hash=System.Security.Cryptography.SHA256.Create())
      return BitConverter.ToString(hash.ComputeHash(data)).Replace("-","").ToLowerInvariant()==Text(expected,"sha256");
  }

  static void RemoveFile(SafeFileHandle file) {
    IntPtr disposition=Marshal.AllocHGlobal(1);
    try {
      Marshal.WriteByte(disposition,1);
      IoStatus status;
      CheckNt(NtSetInformationFile(file,out status,disposition,1,13));
    } finally { Marshal.FreeHGlobal(disposition); }
  }

  public static string Stage(string input) {
    var json=new JavaScriptSerializer {MaxJsonLength=8388608};
    var request=json.Deserialize<Dictionary<string,object>>(input);
    string root=Path.GetFullPath(Text(request,"rootPath")).TrimEnd('\\');
    string[] parts=Components(request);
    bool existing=(bool)request["existing"];
    string nextName=request.ContainsKey("renameTo") ? Text(request,"renameTo") : null;
    if(nextName!=null) ValidateComponent(nextName);
    uint parentAccess=nextName==null ? 0x80000000u : 0x80000002u;
    byte[] bytes=request["content"]==null ? null : Convert.FromBase64String(Text(request,"content"));
    if(parts.Length==0 || (!existing && bytes==null)) throw new FsFault("filesystem_invalid_request");
    var held=new List<SafeFileHandle>();
    try {
      var dir=OpenHandle(null,NativePath(root),true,1,parts.Length==1 ? parentAccess : 0x80000000u,3);
      held.Add(dir);
      if(!FinalPath(dir).Equals(root,StringComparison.OrdinalIgnoreCase) ||
         !MatchesIdentity(Identity(dir),(Dictionary<string,object>)request["rootIdentity"]))
        throw new FsFault("filesystem_path_changed");
      for(int i=0;i<parts.Length-1;++i) {
        dir=OpenHandle(dir,parts[i],true,1,i==parts.Length-2 ? parentAccess : 0x80000000u,3);
        held.Add(dir);
      }
      if(!MatchesIdentity(Identity(dir),(Dictionary<string,object>)request["parent"]))
        throw new FsFault("filesystem_path_changed");
      // FILE_OPEN or exclusive FILE_CREATE. Neither truncates before handle validation.
      uint access=bytes==null ? 0x10080u : 0x40000080u;
      if(request.ContainsKey("expected")) access|=0x80000000u;
      if(nextName!=null) access|=0x10000u; // DELETE for FileRenameInformation
      using(var file=OpenHandle(dir,parts.Last(),false,existing ? 1u : 2u,access,1)) {
        FileInfo info;
        Check(GetFileInformationByHandle(file,out info));
        if(info.Links!=1 || !FinalPath(file).Equals(Path.Combine(FinalPath(dir),parts.Last()),StringComparison.Ordinal))
          throw new FsFault("filesystem_path_changed");
        if(request.ContainsKey("expected") && !MatchesOriginal(file,(Dictionary<string,object>)request["expected"])) return "false";
        if(nextName!=null) SetRelativeName(file,dir,nextName,0,10); // Never replace a distinct file.
        else if(bytes==null) RemoveFile(file);
        if(bytes!=null) using(var stream=new FileStream(file,FileAccess.Write)) {
          stream.Write(bytes,0,bytes.Length);
          stream.SetLength(bytes.Length);
          stream.Flush(true);
        }
      }
      return "true";
    } finally { for(int i=held.Count-1;i>=0;--i) held[i].Dispose(); }
  }
}`].join("\n");

export async function syncWindowsFile(rootPath: string, rootIdentity: WorkspaceIdentity, relativePath: string,
  parent: WorkspaceIdentity, after: string | null, existing: boolean, signal: AbortSignal, renameTo?: string,
  original?: WorkspaceIdentity & {sha256: string}): Promise<void> {
  if (!relativeName(relativePath) || (!existing && after === null)) throw new Error("sandbox_sync_path");
  if (renameTo !== undefined && (!existing || !relativeName(renameTo) || renameTo.includes("/")))
    throw new Error("sandbox_sync_path");
  const content = after === null ? null : Buffer.from(after).toString("base64");
  if (original && !existing) throw new Error("sandbox_sync_path");
  const expected = original && {...original, modifiedNs: original.mtimeNs, changedNs: original.ctimeNs};
  const request = {rootPath, rootIdentity, relativePath, parent, content, existing, renameTo, expected};
  if (await runWindowsFileTask<boolean>(source, JSON.stringify(request), signal) !== true)
    throw new Error(original ? "sandbox_sync_publication_changed" : "sandbox_sync_windows_file");
}
