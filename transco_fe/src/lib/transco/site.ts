// The customer website's address, used by console links (calendar "+ Book",
// Walk-ins form, calendar picture). One place to change it — e.g. the
// switch from my.transcosydney.com.au to the main address.
export const SITE_URL = "https://my.transcosydney.com.au";

/** The address without "https://", for printing on pictures. */
export const SITE_HOST = SITE_URL.replace(/^https?:\/\//, "");
