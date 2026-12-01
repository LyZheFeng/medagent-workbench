import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { MedicalImagingCard } from "./MedicalImagingCard";

const getMedicalService = vi.fn();
const setMedicalService = vi.fn();
const clearMedicalService = vi.fn();
const probeMedicalService = vi.fn();
const connectRetry = vi.fn();

vi.mock("@/lib/tauri", () => ({
  getMedicalService: (...a: unknown[]) => getMedicalService(...a),
  setMedicalService: (...a: unknown[]) => setMedicalService(...a),
  clearMedicalService: (...a: unknown[]) => clearMedicalService(...a),
  probeMedicalService: (...a: unknown[]) => probeMedicalService(...a),
}));

vi.mock("@/lib/runtime", () => ({
  useRuntimeStore: { getState: () => ({ connectRetry }) },
}));

const capabilities = {
  model: "torchxrayvision-resnet50-res512-all",
  classes: 16,
  calibrated: true,
  limitations: ["仅支持正位胸片"],
  disclaimer: "仅供科研参考",
};

describe("MedicalImagingCard", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    getMedicalService.mockReset().mockResolvedValue({ baseUrl: "", hasKey: false });
    setMedicalService.mockReset().mockResolvedValue(undefined);
    clearMedicalService.mockReset().mockResolvedValue(undefined);
    probeMedicalService.mockReset().mockResolvedValue(capabilities);
    connectRetry.mockReset().mockResolvedValue(undefined);
  });

  it("shows the saved address and keeps the stored key when the field is blank", async () => {
    getMedicalService.mockResolvedValue({ baseUrl: "http://gpu-box:8000", hasKey: true });
    render(<MedicalImagingCard />);

    const url = await screen.findByLabelText("Service address");
    await waitFor(() => expect(url).toHaveValue("http://gpu-box:8000"));
    // The key itself is never rendered back — only the fact that one exists.
    expect(screen.getByLabelText("API key")).toHaveValue("");
    expect(screen.getByPlaceholderText("Stored; leave blank to keep it")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(setMedicalService).toHaveBeenCalledWith("http://gpu-box:8000", ""));
    // A restart without reconnecting would leave the client on the old sidecar.
    expect(connectRetry).toHaveBeenCalled();
  });

  it("reports classes, model and limits only after a successful probe", async () => {
    render(<MedicalImagingCard />);
    await waitFor(() => expect(getMedicalService).toHaveBeenCalled());

    await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(
      await screen.findByText(
        "16 classes · torchxrayvision-resnet50-res512-all · thresholds set per view, scores not calibrated",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("仅支持正位胸片")).toBeInTheDocument();
    expect(screen.getByText("Limits")).toBeInTheDocument();
  });

  it("does not claim a connection when the probe fails", async () => {
    probeMedicalService.mockRejectedValue(new Error("connection refused"));
    render(<MedicalImagingCard />);
    await waitFor(() => expect(getMedicalService).toHaveBeenCalled());

    await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(/Could not reach that address/)).toBeInTheDocument();
    expect(screen.queryByText(/scores not calibrated/)).not.toBeInTheDocument();
  });

  it("clears the stored key and the block", async () => {
    getMedicalService.mockResolvedValue({ baseUrl: "http://gpu-box:8000", hasKey: true });
    render(<MedicalImagingCard />);
    await screen.findByDisplayValue("http://gpu-box:8000");

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(clearMedicalService).toHaveBeenCalled());
    expect(connectRetry).toHaveBeenCalled();
  });
});