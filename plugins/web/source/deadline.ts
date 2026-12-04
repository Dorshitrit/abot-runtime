import { withinDeadline as sharedWithinDeadline } from "../../../src/shared/public-http/deadline.js";
import { rethrowWebPluginError } from "./errors.js";

export async function withinDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  abortSignal?: AbortSignal,
): Promise<T> {
  try {
    return await sharedWithinDeadline(promise, deadline, abortSignal);
  } catch (error) {
    return rethrowWebPluginError(error);
  }
}
