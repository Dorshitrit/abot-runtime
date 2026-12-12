import type { FileHandle } from "node:fs/promises";
import { observeMacMetadata, requirePreservableMetadata } from "./mac-document-attributes.js";

// Darwin attrlist(2). Request the returned mask so missing attributes cannot look like zero values.
const returned = 0x80000000;
const fileVersion = returned + 0x02000000 + 0x00040000 + 0x00000800 + 0x2; // file ID, flags, change time, device
const documentId = 0x00100000;
const volumeFields = 0x00004000 + 0x00020000 + 0x00100000; // mount flags, capabilities, file-system name
function attrlist(common: number, volume = 0) {
  const fields = Buffer.alloc(24);
  fields.writeUInt16LE(5); // ATTR_BIT_MAP_COUNT
  fields.writeUInt32LE(common, 4);
  fields.writeUInt32LE(volume, 8);
  return fields.toString("base64");
}

// Both comparison and publication use the same Darwin fields and the same descriptor-relative NOFOLLOW lookup.
export const macTrackingNative = `
ObjC.bindFunction("fgetattrlist", ["int", ["int", "void *", "void *", "unsigned long", "unsigned long"]]);
ObjC.bindFunction("getattrlistat", ["int", ["int", "char *", "void *", "void *", "unsigned long", "unsigned long"]]);
function decoded(text) { return $.NSData.alloc.initWithBase64EncodedStringOptions(text, 0); }
const versionFields = decoded("${attrlist(fileVersion)}");
const trackedFields = decoded("${attrlist(fileVersion + documentId)}");
const volumeFields = decoded("${attrlist(returned, returned + volumeFields)}");
function readAttributes(fd, name, fields, options) {
  const result = $.NSMutableData.dataWithLength(256);
  const status = name === null ? $.fgetattrlist(fd, fields.bytes, result.mutableBytes, 256, options) :
    $.getattrlistat(fd, name, fields.bytes, result.mutableBytes, 256, options);
  if (status !== 0) throw Error("unverified");
  return result;
}
function encodedRange(data, offset, length) {
  return data.subdataWithRange($.NSMakeRange(offset, length)).base64EncodedStringWithOptions(0).js;
}
function encode(data) { return data.base64EncodedStringWithOptions(0).js; }
function namedTrackingMatches(fd, name, expected) {
  const version = readAttributes(fd, name, versionFields, 1);
  if (encodedRange(version, 4, 4) !== "${u32(fileVersion)}" ||
      encodedRange(version, 44, 4) !== (expected ? "QAAAAA==" : "AAAAAA==")) return false;
  if (!expected) return true;
  const tracked = readAttributes(fd, name, trackedFields, 0x21);
  return encodedRange(tracked, 4, 4) === "${u32(fileVersion + documentId)}" &&
    encodedRange(tracked, 44, 4) === "QAAAAA==" && encodedRange(tracked, 48, 4) === expected;
}`;

function u32(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes.toString("base64");
}
export function nativeExpectedDocumentId(id: number | null) {
  return id === null ? "" : u32(id);
}

const inspect = macTrackingNative + `
function run(args) {
  function bound(fields, options) {
    const held = readAttributes(3, null, fields, options);
    const named = readAttributes(-2, args[0], fields, options); // AT_FDCWD; path is absolute.
    if (!held.isEqualToData(named)) throw Error("unverified");
    return held;
  }
  const initial = bound(versionFields, 1);
  const parts = [encode(initial)];
  // Only ask for a document ID when the kernel already marks the file as tracked.
  if (encodedRange(initial, 44, 4) === "QAAAAA==") {
    parts.push(encode(readAttributes(3, null, volumeFields, 0)));
    parts.push(encode(bound(trackedFields, 0x21))); // FSOPT_ATTR_CMN_EXTENDED | FSOPT_NOFOLLOW
    if (!initial.isEqualToData(bound(versionFields, 1))) throw Error("unverified");
  }
  return parts.join(" ");
}`;

/** Returns null for untracked files. Tracked documents must belong to local APFS with document ID support. */
export async function inspectMacDocumentTracking(source: FileHandle, path: string, signal?: AbortSignal): Promise<number | null> {
  const output = await observeMacMetadata("/usr/bin/osascript", ["-l", "JavaScript", "-e", inspect, "--", path], [source.fd], signal);
  const [version, volume, tracked] = output.trim().split(" ").map(value => Buffer.from(value, "base64"));
  if (version.length !== 256 || version.readUInt32LE() !== 56 || version.readUInt32LE(4) !== fileVersion)
    throw new Error("sandbox_review_metadata_unverified");
  const flags = version.readUInt32LE(44);
  if (flags === 0) return null;
  requirePreservableMetadata(flags === 64);
  if (volume?.length !== 256 || tracked?.length !== 256) throw new Error("sandbox_review_metadata_unverified");
  requirePreservableMetadata(volume.readUInt32LE(4) === returned && volume.readUInt32LE(8) === volumeFields);
  // getattrlist(2) packs the mount flags, 4 capability words, 4 validity words, then the fs-type attrreference.
  const nameRef = 60;
  const start = nameRef + volume.readInt32LE(nameRef);
  const end = start + volume.readUInt32LE(nameRef + 4);
  const volumeLength = volume.readUInt32LE();
  if (start < nameRef + 8 || end > volumeLength || volumeLength > volume.length)
    throw new Error("sandbox_review_metadata_unverified");
  requirePreservableMetadata(volume.subarray(start, end).toString("latin1") === "apfs\0" &&
    (volume.readUInt32LE(24) & 0x1000) !== 0 && // MNT_LOCAL
    (volume.readUInt32LE(28) & volume.readUInt32LE(44) & 0x00080000) !== 0); // VOL_CAP_FMT_DOCUMENT_ID
  requirePreservableMetadata(tracked.readUInt32LE(4) === fileVersion + documentId && tracked.readUInt32LE() === 60);
  if (tracked.readUInt32LE(44) !== flags) throw new Error("sandbox_review_metadata_unverified");
  const id = tracked.readUInt32LE(48);
  requirePreservableMetadata(id !== 0);
  return id;
}
