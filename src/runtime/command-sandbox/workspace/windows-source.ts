import { WINDOWS_FILESYSTEM_AUTHORITY } from "../../../shared/windows-file-io/authority-script.js";
import { WINDOWS_FILESYSTEM_NATIVE } from "../../../shared/windows-file-io/native-script.js";
import { WINDOWS_FILE_READ_BYTES } from "../../../shared/windows-file-io/read-bytes-script.js";

const staging = String.raw`
public static partial class AbotFilesystem {
  static string UnixNs(long ticks) { return ((ticks-116444736000000000L)*100L).ToString(); }

  static void CheckDirectory(SafeFileHandle dir, Dictionary<string,object> expected) {
    var basic=Basic(dir);
    if (!MatchesIdentity(Identity(dir), expected) || UnixNs(basic.Modified)!=Text(expected,"mtimeNs") ||
        UnixNs(basic.Changed)!=Text(expected,"ctimeNs")) throw new FsFault("sandbox_workspace_changed");
  }

  static object Entries(SafeFileHandle dir, string device, int limit, bool directoriesOnly) {
    var entries=new List<object>();
    IntPtr buffer=Marshal.AllocHGlobal(65536);
    try {
      int kind=11, seen=0;
      for (;;) {
        if (!GetFileInformationByHandleEx(dir,kind,buffer,65536)) {
          uint error=(uint)Marshal.GetLastWin32Error(); if(error==18) break; NativeFailure(error);
        }
        kind=10;
        int offset=0;
        for (;;) {
          int next=Marshal.ReadInt32(buffer,offset), length=Marshal.ReadInt32(buffer,offset+60);
          if(length<0 || length%2!=0 || offset+104+length>65536) throw new FsFault("sandbox_workspace_native_result");
          string name=Marshal.PtrToStringUni(IntPtr.Add(buffer,offset+104),length/2);
          if(name!="." && name!="..") {
            if(++seen>limit) throw new FsFault("sandbox_workspace_entry_limit");
            uint attr=(uint)Marshal.ReadInt32(buffer,offset+56);
            bool directory=(attr&16)!=0, special=(attr&0x3440)!=0;
            if(directoriesOnly) {
              if(!directory || special || String.Equals(name,".git",StringComparison.OrdinalIgnoreCase))
                return Record("directoriesOnly",false);
            } else {
              var id=Record("device",device,"inode",((ulong)Marshal.ReadInt64(buffer,offset+96)).ToString(),
              "birthtimeNs",UnixNs(Marshal.ReadInt64(buffer,offset+8)),
              "mtimeNs",UnixNs(Marshal.ReadInt64(buffer,offset+24)),"ctimeNs",UnixNs(Marshal.ReadInt64(buffer,offset+32)),
              "size",Marshal.ReadInt64(buffer,offset+40),"mode",(attr&1)!=0?292:438,"links",1);
              entries.Add(Record("name",name,"kind",special?"special":directory?"directory":"file","identity",id));
            }
          }
          if(next==0) break;
          if(next<104 || offset+next>=65536) throw new FsFault("sandbox_workspace_native_result");
          offset+=next;
        }
      }
    } finally { Marshal.FreeHGlobal(buffer); }
    return directoriesOnly ? Record("directoriesOnly",true) : Record("entries",entries);
  }

  static bool HasOnlyDefaultStream(SafeFileHandle file) {
    IntPtr data=Marshal.AllocHGlobal(64);
    try {
      if(!GetFileInformationByHandleEx(file,7,data,64)) {
        uint error=(uint)Marshal.GetLastWin32Error(); if(error==122 || error==234) return false; NativeFailure(error);
      }
      return Marshal.ReadInt32(data,0)==0 && Marshal.ReadInt32(data,4)==14 &&
        Marshal.PtrToStringUni(IntPtr.Add(data,24),7)=="::$DATA";
    } finally { Marshal.FreeHGlobal(data); }
  }

  static object ReadEntry(SafeFileHandle parent, Dictionary<string,object> input, int maximum) {
    string name=Text(input,"name"); ValidateComponent(name);
    var id=(Dictionary<string,object>)input["identity"];
    using(var file=OpenHandle(parent,name,false,1,0x80000000,1)) {
      FileInfo stat; Check(GetFileInformationByHandle(file,out stat));
      if(stat.Links!=1) return Record("name",name,"omission","linked");
      if(!HasOnlyDefaultStream(file)) return Record("name",name,"omission","special");
      var metadata=Metadata(file);
      if(!MatchesIdentity(Identity(file),id) ||
          Convert.ToInt64(metadata["size"])!=Convert.ToInt64(id["size"]) ||
          Text(metadata,"modifiedNs")!=Text(id,"mtimeNs") || Text(metadata,"changedNs")!=Text(id,"ctimeNs"))
        throw new FsFault("sandbox_workspace_changed");
      long size=Convert.ToInt64(metadata["size"]);
      if(size>maximum) throw new FsFault("sandbox_workspace_file_limit");
      byte[] bytes=ReadBytes(file,0,(int)size);
      if(!SameMetadata(metadata,Metadata(file))) throw new FsFault("sandbox_workspace_changed");
      return Record("name",name,"data",Convert.ToBase64String(bytes));
    }
  }

  public static string Stage(string serialized) {
    var json=new JavaScriptSerializer {MaxJsonLength=8388608};
    var request=json.Deserialize<Dictionary<string,object>>(serialized);
    var identity=(Dictionary<string,object>)request["identity"];
    var parts=Components(request);
    using(var chain=new DirectoryChain(request)) {
      chain.Walk(parts,parts.Length,false); CheckDirectory(chain.Current,identity);
      object packet;
      if(!request.ContainsKey("reads")) packet=Entries(chain.Current,Text(identity,"device"),Limit(request,"maxEntries",8000),
        request.ContainsKey("directoriesOnly") && Convert.ToBoolean(request["directoriesOnly"]));
      else {
        var files=new List<object>();
        foreach(var entry in (System.Collections.IEnumerable)request["reads"])
          files.Add(ReadEntry(chain.Current,(Dictionary<string,object>)entry,Limit(request,"maxFile",2097152)));
        packet=Record("files",files);
      }
      CheckDirectory(chain.Current,identity);
      return json.Serialize(packet);
    }
  }
}
`;
export const windowsStagingSource = [WINDOWS_FILESYSTEM_NATIVE, WINDOWS_FILESYSTEM_AUTHORITY, WINDOWS_FILE_READ_BYTES, staging].join("\n");
