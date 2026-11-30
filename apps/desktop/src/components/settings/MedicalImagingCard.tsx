import { useEffect, useState } from "react";
import { CheckCircle2, XCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useRuntimeStore } from "@/lib/runtime";
import {
  clearMedicalService,
  getMedicalService,
  probeMedicalService,
  setMedicalService,
  type MedicalCapabilities,
} from "@/lib/tauri";
import { buttonCls, inputCls } from "./inputCls";
import { Section } from "./Section";

/** What the shipped deployment of the imaging service listens on. */
const DEFAULT_URL = "http://10.14.6.11:8000";

/**
 * The second model service: a chest X-ray classifier the agent reaches through
 * the built-in `cxr_analyze` tool.
 *
 * Two fields only, because that is the whole contract (G2): an address and a
 * key. The key goes to the OS credential store, not to `opencode.json`, and not
 * into this component's state beyond the keystrokes that typed it. The image
 * itself never enters the language model — the tool uploads the file to this
 * address and hands the model probabilities.
 *
 * Separate from the provider card on purpose: a provider supplies the model
 * that writes the answer, this supplies the model that reads the film. Merging
 * them would suggest a chat model could be pasted here.
 */
export function MedicalImagingCard() {
  const { t } = useTranslation(["settings", "common"]);
  const [baseUrl, setBaseUrl] = useState(DEFAULT_URL);
  const [apiKey, setApiKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [probe, setProbe] = useState<MedicalCapabilities | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void getMedicalService()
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
      await setMedicalService(baseUrl.trim(), apiKey.trim());
      // The sidecar was restarted with the new environment; reconnect so the
      // next turn is served by it instead of the connection we still hold.
      await useRuntimeStore.getState().connectRetry();
      // Read the stored state back: the address is normalised (trailing slash
      // dropped) and a blank key means "keep the stored one" — which may still
      // be nothing at all.
      const info = await getMedicalService();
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
      setProbe(await probeMedicalService(baseUrl.trim()));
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
      await clearMedicalService();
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
    <Section title={t("medical.title")} hint={t("medical.hint")}>
      <div className="grid gap-2.5 sm:grid-cols-[minmax(0,1fr)_auto]">
        <label className="sr-only" htmlFor="medical-url">
          {t("medical.fieldUrl")}
        </label>
        <input
          id="medical-url"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder={t("medical.urlPlaceholder")}
          spellCheck={false}
          className={inputCls("min-w-0 font-mono")}
        />
        <button
          className={buttonCls("justify-center")}
          onClick={() => void test()}
          disabled={busy !== null || !baseUrl.trim()}
        >
          {busy === "test" ? t("medical.testing") : t("medical.test")}
        </button>
      </div>

      <div className="mt-2 grid gap-2.5 sm:grid-cols-[minmax(0,1fr)_auto]">
        <label className="sr-only" htmlFor="medical-key">
          {t("medical.fieldKey")}
        </label>
        <input
          id="medical-key"
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={hasKey ? t("medical.keyStored") : t("medical.keyHintPlaceholder")}
          spellCheck={false}
          autoComplete="off"
          className={inputCls("min-w-0 font-mono")}
        />
        <button
          className={buttonCls("justify-center bg-accent text-accent-fg hover:bg-accent/90")}
          onClick={() => void save()}
          disabled={busy !== null || !baseUrl.trim()}
        >
          {busy === "save" ? t("medical.saving") : t("medical.save")}
        </button>
      </div>

      {probe && (
        <div className="mt-2 flex items-start gap-2 border-t border-faint pt-2.5 text-[12.5px] text-muted">
          <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-ok" />
          <div className="min-w-0">
            <div className="text-text">
              {probe.calibrated
                ? t("medical.connected", { classes: probe.classes, model: probe.model ?? "—" })
                : t("medical.connectedUncalibrated", { classes: probe.classes, model: probe.model ?? "—" })}
            </div>
            {probe.limitations.length > 0 && (
              <>
                <div className="mt-1 font-medium text-muted">{t("medical.limitations")}</div>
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
            {t("medical.probeFailed")}: {error}
          </span>
        </div>
      )}

      <p className="mt-2 border-t border-faint pt-2.5 text-[12px] leading-relaxed text-muted">
        {t("medical.note")}
      </p>

      {(hasKey || probe) && (
        <button
          className="mt-1 text-[12px] text-muted transition-colors hover:text-error"
          onClick={() => void remove()}
          disabled={busy !== null}
        >
          {busy === "remove" ? t("medical.removing") : t("medical.remove")}
        </button>
      )}
    </Section>
  );
}