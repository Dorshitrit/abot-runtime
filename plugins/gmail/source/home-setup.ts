import store from "../account/connection.cjs";
import { authorizeGmail, DESKTOP_SETUP, readDesktopClient } from "../account/oauth.cjs";
import { GmailHomeError, homeError } from "./home-error.js";
import { createGoogleHomeSetup } from "./google-home-setup.js";

export function createHomeSetup(root: string, lifetime: AbortSignal, authorize = authorizeGmail, discardRetiredPreview?: () => void) {
  return createGoogleHomeSetup(root, lifetime, {
    product: "Gmail", setupUrl: DESKTOP_SETUP, store, readDesktopClient, authorize, discardRetiredPreview,
    HomeError: GmailHomeError, toHomeError: homeError,
  });
}
