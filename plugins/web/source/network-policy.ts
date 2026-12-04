import { parsePublicHttpUrl as parseSharedUrl } from "../../../src/shared/public-http/network-policy.js";
import { rethrowWebPluginError } from "./errors.js";

export {
  isPublicAddress,
  isPublicIpv4,
  isPublicIpv6,
} from "../../../src/shared/public-http/network-policy.js";
export type {
  PublicAddress,
  HostResolver,
} from "../../../src/shared/public-http/network-policy.js";

export function parsePublicHttpUrl(rawUrl: string): URL {
  try {
    return parseSharedUrl(rawUrl);
  } catch (error) {
    return rethrowWebPluginError(error);
  }
}
