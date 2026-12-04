import store from "../account/connection.cjs";
import { authorizeCalendar, DESKTOP_SETUP, readDesktopClient } from "../account/oauth.cjs";
import { CalendarHomeError, homeError } from "./home-error.js";
import { createGoogleHomeSetup } from "../../gmail/source/google-home-setup.js";

export function createHomeSetup(root: string, lifetime: AbortSignal, authorize = authorizeCalendar, discardRetiredPreview?: () => void) {
  return createGoogleHomeSetup(root, lifetime, {
    product: "Calendar", setupUrl: DESKTOP_SETUP, store, readDesktopClient, authorize, discardRetiredPreview,
    HomeError: CalendarHomeError, toHomeError: homeError,
  });
}
