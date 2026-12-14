export const iosMobileAppUrl = import.meta.env.VITE_MTALK_IOS_APP_URL?.trim() || "";
export const androidMobileAppUrl = import.meta.env.VITE_MTALK_ANDROID_APP_URL?.trim() || "";
export const hasMobileAppStoreLinks = iosMobileAppUrl.length > 0 || androidMobileAppUrl.length > 0;
