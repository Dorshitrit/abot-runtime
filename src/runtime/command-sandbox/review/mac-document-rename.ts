import { macTrackingNative } from "./mac-document-tracking.js";

// getattrlistat reads these fixed-size Darwin SDK attributes without following symlinks.
// This is a consistency check immediately adjacent to the rename, not a filesystem CAS.
const attributes = Buffer.alloc(24);
attributes.writeUInt16LE(5, 0); // struct attrlist.bitmapcount
// Device, type, creation/modification/change times, owner, group, mode, flags and file ID.
attributes.writeUInt32LE(0x02000000 | 0x00078000 | 0x00000e00 | 0x0000000a, 4);
// File attribute group: link count and data length.
attributes.writeUInt32LE(0x00000201, 16);

export const macDocumentRenameGuard = macTrackingNative + `
const fields = $.NSData.alloc.initWithBase64EncodedStringOptions("${attributes.toString("base64")}", 0);
function documentVersion(fd, name) {
  const result = $.NSMutableData.dataWithLength(128);
  return $.getattrlistat(fd, name, fields.bytes, result.mutableBytes, 128, 1) === 0 ? result : null;
}
function sameVersion(version, fd, name) {
  const current = documentVersion(fd, name);
  return current !== null && version.isEqualToData(current);
}`;
