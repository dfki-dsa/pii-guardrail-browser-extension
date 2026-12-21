import sites from './sites.json';

export interface Site {
  id: string;
  label: string;
  url: string;
  /** Present only on a signed-out page that has a message box of its own, unlike the real chat's. */
  signedOutMarker?: string;
}

export const SITES: readonly Site[] = sites;
