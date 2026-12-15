import { useEffect, useState } from "react";
import { CheckCircle2, XCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useRuntimeStore } from "@/lib/runtime";
import {
  clearCtService,
  getCtService,
  probeCtService,
  setCtService,
  type CtCapabilities,
} from "@/lib/tauri";
import { buttonCls, inputCls } from "./inputCls";
import { Section } from "./Section";

/** Where the shipped deployment of the CT nodule service listens. */
const DEFAULT_URL = "http://10.14.6.11:8110";

/**
 * The third model service: a chest-CT nodule detector the agent reaches through
 * the built-in `ct_nodule_localize` tool.
 *
 * Same two fields and the same key handling as `MedicalImagingCard` — address
 * plus key, key in the OS credential store, never read back into the form. Kept
 * separate because the tasks differ: one reads a film, this one finds and
 * locates nodules in a volume.
 */
export function CtImagingCard() {
  const { t } = useTranslation(["settings", "common"]);
  const [baseUrl, setBaseUrl] = useState(DEFAULT_URL);
  const [apiKey, setApiKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [probe, setProbe] = useState<CtCapabilities | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void getCtService()
      .then((info) => {
        if (!live) return;
        if (info.baseUrl) setBaseUrl(info.baseUrl);
        setHasKey(info.hasKey);
      })
      .catch(() => {
        /* an unreadable config shows the default address; saving fixes it */
      });
    return () => {
      live = false;
    };
  }, []);

  const save = async () => {
    setBusy("save");
    setError(null);
    try {
      await setCtService(baseUrl.trim(), apiKey.trim());
      // The sidecar was restarted with the new environment; reconnect so the
      // next turn is served by it instead of the connection we still hold.
      await useRuntimeStore.getState().connectRetry();
      const info = await getCtService();
      if (info.baseUrl) setBaseUrl(info.baseUrl);
      setHasKey(info.hasKey);
      setApiKey("");
      setProbe(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy("test");
    setError(null);
    setProbe(null);
    try {
      setProbe(await probeCtService(baseUrl.trim()));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy("remove");
    setError(null);
    try {
      await clearCtService();
      await useRuntimeStore.getState().connectRetry();
      setBaseUrl(DEFAULT_URL);
      setApiKey("");
      setHasKey(false);
      setProbe(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Section title={t("ct.title")} hint={t("ct.hint")}>
      <div className="grid gap-2.5 sm:grid-cols-[minmax(0,1fr)_auto]">
        <label className="sr-only" htmlFor="ct-url">
          {t("ct.fieldUrl")}
        </label>
        <input
          id="ct-url"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder={t("ct.urlPlaceholder")}
          spellCheck={false}
          className={inputCls("min-w-0 font-mono")}
        />
        <button
          className={buttonCls("justify-center")}
          onClick={() => void test()}
          disabled={busy !== null || !baseUrl.trim()}
        >
          {busy === "test" ? t("ct.testing") : t("ct.test")}
        </button>
      </div>

      <div className="mt-2 grid gap-2.5 sm:grid-cols-[minmax(0,1fr)_auto]">
        <label className="sr-only" htmlFor="ct-key">
          {t("ct.fieldKey")}
        </label>
        <input
          id="ct-key"
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={hasKey ? t("ct.keyStored") : t("ct.keyHintPlaceholder")}
          spellCheck={false}
          autoComplete="off"
          className={inputCls("min-w-0 font-mono")}
        />
        <button
          className={buttonCls("justify-center bg-accent text-accent-fg hover:bg-accent/90")}
          onClick={() => void save()}
          disabled={busy !== null || !baseUrl.trim()}
        >
          {busy === "save" ? t("ct.saving") : t("ct.save")}
        </button>
      </div>

      {probe && (
        <div className="mt-2 flex items-start gap-2 border-t border-faint pt-2.5 text-[12.5px] text-muted">
          <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-ok" />
          <div className="min-w-0">
            <div className="text-text">
              {t(probe.ready ? "ct.connected" : "ct.connectedNotReady", {
                task: probe.task || "—",
                formats: probe.inputFormats.join(", ") || "—",
              })}
            </div>
            {probe.limitations.length > 0 && (
              <>
                <div className="mt-1 font-medium text-muted">{t("ct.limitations")}</div>
                <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                  {probe.limitations.map((line) => (
                    <li key={line} className="break-words">
                      {line}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </div>
      )}

      {error && (
        <div className="mt-2 flex items-start gap-2 border-t border-faint pt-2.5 text-[12.5px] text-error">
          <XCircle size={14} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">
            {t("ct.probeFailed")}: {error}
          </span>
        </div>
      )}

      <p className="mt-2 border-t border-faint pt-2.5 text-[12px] leading-relaxed text-muted">
        {t("ct.note")}
      </p>

      {(hasKey || probe) && (
        <button
          className="mt-1 text-[12px] text-muted transition-colors hover:text-error"
          onClick={() => void remove()}
          disabled={busy !== null}
        >
          {busy === "remove" ? t("ct.removing") : t("ct.remove")}
        </button>
      )}
    </Section>
  );
}