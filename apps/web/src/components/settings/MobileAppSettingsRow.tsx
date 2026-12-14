import { msg, T, useGT, useMessages, Var } from "gt-react";

import { AndroidIcon, AppleIcon } from "../Icons";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { QRCodeSvg } from "../ui/qr-code";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const iosAppUrl = import.meta.env.VITE_MTALK_IOS_APP_URL?.trim() || "";
const androidAppUrl = import.meta.env.VITE_MTALK_ANDROID_APP_URL?.trim() || "";

const stores = [
  ...(iosAppUrl
    ? [
        {
          label: msg("iPhone and iPad"),
          store: "TestFlight",
          url: iosAppUrl,
          Icon: AppleIcon,
        },
      ]
    : []),
  ...(androidAppUrl
    ? [
        {
          label: "Android",
          store: "Android",
          url: androidAppUrl,
          Icon: AndroidIcon,
        },
      ]
    : []),
];

export const hasMobileAppStoreLinks = stores.length > 0;

export function MobileAppSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  if (stores.length === 0) return null;
  return (
    <SettingsRow
      {...searchableSetting("mobile-app")}
      description={gt`Connect to your server from your phone or tablet.`}
      control={
        <div className="flex flex-wrap items-center gap-2">
          {stores.map(({ label, store, url, Icon }) => (
            <Popover key={store}>
              <PopoverTrigger render={<Button size="sm" variant="outline" />}>
                <Icon />
                {m(label)}
              </PopoverTrigger>
              <PopoverPopup align="end">
                <div className="flex flex-col items-center gap-3">
                  <PopoverTitle>{store}</PopoverTitle>
                  <p className="text-xs text-muted-foreground">
                    <T>Scan with your phone camera.</T>
                  </p>
                  <div className="rounded-lg bg-white p-1.5">
                    <QRCodeSvg
                      value={url}
                      size={128}
                      level="M"
                      marginSize={1}
                      title={gt`${{ store }} link`}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    render={<a href={url} target="_blank" rel="noreferrer noopener" />}
                  >
                    <T>
                      Open <Var>{store}</Var>
                    </T>
                  </Button>
                </div>
              </PopoverPopup>
            </Popover>
          ))}
        </div>
      }
    />
  );
}
