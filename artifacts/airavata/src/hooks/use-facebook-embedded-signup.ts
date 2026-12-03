/**
 * useFacebookEmbeddedSignup
 *
 * Launches the WhatsApp Embedded Signup popup via the Facebook JS SDK.
 * On success the auth code is sent to the backend which exchanges it for
 * a WhatsApp Business access token and stores it against the logged-in user.
 *
 * Config ID: 2519748081877556
 * App ID:    1324395306544610
 */

import { useState, useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";
import { api, masterApi, masterTokenStorage } from "@/lib/api";

const CONFIG_ID = "2519748081877556";
const AUTOGAMMA_BUSINESS_PORTFOLIO_ID = "1095808928435058";
const AUTOGAMMA_REQUIRED_WABA_ID = "1389597003041842";

function isAutoGammaBusiness(businessName?: string) {
  return String(businessName ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .startsWith("autogamma");
}

declare global {
  interface Window {
    fbSDKReady?: boolean;
    FB: {
      init: (opts: Record<string, unknown>) => void;
      login: (
        cb: (response: FBLoginResponse) => void,
        opts: Record<string, unknown>,
      ) => void;
    };

    fbAsyncInit?: () => void;
  }
}

interface FBLoginResponse {
  status: "connected" | "not_authorized" | "unknown";

  authResponse?: {
    code?: string;
    accessToken?: string;
    userID?: string;
  };
}

export function useFacebookEmbeddedSignup(
  onSuccess?: () => void,
  targetUserId?: string,
  targetBusinessName?: string,
) {
  const [isConnecting, setIsConnecting] = useState(false);
  const signupIdsRef = useRef<{ wabaId?: string; phoneNumberId?: string }>({});

  useEffect(() => {
    const handleSignupMessage = (event: MessageEvent) => {
      let originHost = "";
      try {
        originHost = new URL(event.origin).hostname;
      } catch {
        return;
      }

      if (originHost !== "facebook.com" && !originHost.endsWith(".facebook.com")) {
        return;
      }

      let message: unknown = event.data;
      if (typeof message === "string") {
        try {
          message = JSON.parse(message);
        } catch {
          return;
        }
      }

      if (!message || typeof message !== "object") return;
      const data = message as {
        type?: string;
        event?: string;
      data?: {
        waba_id?: string;
        messaging_account_ids?: string[];
        phone_number_id?: string;
        is_on_biz_app?: boolean;
      };
      };

      if (data.type !== "WA_EMBEDDED_SIGNUP") return;
      console.log("[WhatsApp Embedded Signup] postMessage received", {
        origin: event.origin,
        type: data.type,
        event: data.event,
        hasWabaId: Boolean(data.data?.waba_id),
        hasPhoneNumberId: Boolean(data.data?.phone_number_id),
      });

      const isSignupFinished =
        data.event === "FINISH" ||
        data.event === "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING";
      if (isSignupFinished && data.data) {
        signupIdsRef.current = {
          wabaId: data.data.waba_id ?? data.data.messaging_account_ids?.[0],
          phoneNumberId: data.data.phone_number_id,
        };
        console.log("[WhatsApp Embedded Signup] FINISH IDs captured", {
          wabaId: data.data.waba_id ?? data.data.messaging_account_ids?.[0],
          phoneNumberId: data.data.phone_number_id,
          isOnBusinessApp: data.data.is_on_biz_app ?? null,
        });
      }
    };

    window.addEventListener("message", handleSignupMessage);
    return () => window.removeEventListener("message", handleSignupMessage);
  }, []);

  const launch = useCallback((overrideTargetUserId?: string, overrideBusinessName?: string) => {
    const connectionTargetUserId = overrideTargetUserId ?? targetUserId;
    const connectionBusinessName = overrideBusinessName ?? targetBusinessName;
    const isAutoGamma = isAutoGammaBusiness(connectionBusinessName);
    if (
      connectionTargetUserId &&
      !/^[a-f\d]{24}$/i.test(connectionTargetUserId)
    ) {
      toast.error("The selected account ID is invalid. Refresh the user list and try again.");
      return;
    }
    if (connectionTargetUserId && !masterTokenStorage.get()) {
      toast.error("Your Master Admin session has expired. Sign in again before connecting this account.");
      return;
    }
    if (typeof window.FB === "undefined" || !window.fbSDKReady) {
      toast.error(
        "Facebook SDK is still loading — please try again in a moment.",
      );
      return;
    }

    setIsConnecting(true);
    signupIdsRef.current = {};
    if (isAutoGamma) {
      toast.info("Connect Auto Gamma’s existing WhatsApp Business app", {
        description: `Choose the existing-account option. Airavata will only accept WABA ${AUTOGAMMA_REQUIRED_WABA_ID}.`,
      });
    }
    console.group("[WhatsApp Embedded Signup] Starting OAuth dialog");
    console.log("Current page:", window.location.href);
    console.log("config_id:", CONFIG_ID);
    console.log("response_type:", "code");
    console.groupEnd();

    window.FB.login(
      (response: FBLoginResponse) => {
        console.group("[WhatsApp Embedded Signup] Facebook SDK response");
        console.log("status:", response.status);
        console.log("has authResponse:", Boolean(response.authResponse));
        console.log("has authorization code:", Boolean(response.authResponse?.code));
        console.log(
          "authResponse keys:",
          response.authResponse ? Object.keys(response.authResponse) : [],
        );
        console.groupEnd();

        if (response.status !== "connected" || !response.authResponse?.code) {
          setIsConnecting(false);

          if (response.status !== "connected") {
            toast.error("Facebook login was cancelled or failed.");
          }

          return;
        }

        void (async () => {
          try {
            console.group("[WhatsApp Embedded Signup] Sending code to backend");
            console.log("POST /whatsapp/onboard");
            console.log("code present:", true);
            console.log("code length:", response.authResponse!.code!.length);
            console.log("captured postMessage IDs:", {
              wabaId: signupIdsRef.current.wabaId ?? null,
              phoneNumberId: signupIdsRef.current.phoneNumberId ?? null,
            });
            console.groupEnd();

            const client = connectionTargetUserId ? masterApi : api;
            const endpoint = connectionTargetUserId
              ? `/master-admin/users/${connectionTargetUserId}/connect`
              : "/whatsapp/onboard";
            await client.post(endpoint, {
              code: response.authResponse!.code,
              waba_id: signupIdsRef.current.wabaId,
              phone_number_id: signupIdsRef.current.phoneNumberId,
            });

            toast.success("WhatsApp Business Account connected successfully!");

            onSuccess?.();
          } catch (err: unknown) {
            const msg =
              err instanceof Error ? err.message : "Failed to connect account";

            toast.error(
              connectionTargetUserId && /unauthorized|401/i.test(msg)
                ? "Your Master Admin session is no longer valid. Sign in again, then retry the connection."
                : msg,
            );
          } finally {
            setIsConnecting(false);
          }
        })();
      },
      {
        config_id: CONFIG_ID,
        response_type: "code",
        override_default_response_type: true,

        extras: isAutoGamma
          ? {
              version: "v5",
              setup: {
                business: {
                  id: AUTOGAMMA_BUSINESS_PORTFOLIO_ID,
                },
              },
            }
          : {
              version: "v4",
              sessionInfoVersion: 3,
              featureType: "whatsapp_business_app_onboarding",
            },
      },
    );
  }, [onSuccess, targetBusinessName, targetUserId]);

  return {
    launch,
    isConnecting,
  };
}
