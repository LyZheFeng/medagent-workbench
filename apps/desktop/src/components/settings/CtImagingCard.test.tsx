import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { CtImagingCard } from "./CtImagingCard";

const getCtService = vi.fn();
const setCtService = vi.fn();
const clearCtService = vi.fn();
const probeCtService = vi.fn();
const connectRetry = vi.fn();

vi.mock("@/lib/tauri", () => ({
  getCtService: (...a: unknown[]) => getCtService(...a),
  setCtService: (...a: unknown[]) => setCtService(...a),
  clearCtService: (...a: unknown[]) => clearCtService(...a),
  probeCtService: (...a: unknown[]) => probeCtService(...a),
}));

vi.mock("@/lib/runtime", () => ({
  useRuntimeStore: { getState: () => ({ connectRetry }) },
}));

const capabilities = {
  task: "lung_nodule_detection",
  inputFormats: ["dicom_zip", "nifti"],
  limitations: ["仅支持胸部 CT"],
  disclaimer: "仅供科研参考",
  ready: true,
};

describe("CtImagingCard", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    getCtService.mockReset().mockResolvedValue({ baseUrl: "", hasKey: false });
    setCtService.mockReset().mockResolvedValue(undefined);
    clearCtService.mockReset().mockResolvedValue(undefined);
    probeCtService.mockReset().mockResolvedValue(capabilities);
    connectRetry.mockReset().mockResolvedValue(undefined);
  });

  it("shows the saved address and keeps the stored key when the field is blank", async () => {
    getCtService.mockResolvedValue({ baseUrl: "http://gpu-box:8110", hasKey: true });
    render(<CtImagingCard />);

    const url = await screen.findByLabelText("Service address");
    await waitFor(() => expect(url).toHaveValue("http://gpu-box:8110"));
    expect(screen.getByLabelText("API key")).toHaveValue("");
    expect(screen.getByPlaceholderText("Stored; leave blank to keep it")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(setCtService).toHaveBeenCalledWith("http://gpu-box:8110", ""));
    expect(connectRetry).toHaveBeenCalled();
  });

  it("reports the task, inputs and limits only after a successful probe", async () => {
    render(<CtImagingCard />);
    await waitFor(() => expect(getCtService).toHaveBeenCalled());

    await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(
      await screen.findByText("lung_nodule_detection · inputs dicom_zip, nifti · weights loaded"),
    ).toBeInTheDocument();
    expect(screen.getByText("仅支持胸部 CT")).toBeInTheDocument();
    expect(screen.getByText("Limits")).toBeInTheDocument();
  });

  it("does not claim the model is loaded when health says otherwise", async () => {
    probeCtService.mockResolvedValue({ ...capabilities, ready: false });
    render(<CtImagingCard />);
    await waitFor(() => expect(getCtService).toHaveBeenCalled());

    await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(/weights not loaded/)).toBeInTheDocument();
  });

  it("does not claim a connection when the probe fails", async () => {
    probeCtService.mockRejectedValue(new Error("connection refused"));
    render(<CtImagingCard />);
    await waitFor(() => expect(getCtService).toHaveBeenCalled());

    await userEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(/Could not reach that address/)).toBeInTheDocument();
    expect(screen.queryByText(/weights loaded/)).not.toBeInTheDocument();
  });

  it("clears the stored key and the block", async () => {
    getCtService.mockResolvedValue({ baseUrl: "http://gpu-box:8110", hasKey: true });
    render(<CtImagingCard />);
    await screen.findByDisplayValue("http://gpu-box:8110");

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(clearCtService).toHaveBeenCalled());
    expect(connectRetry).toHaveBeenCalled();
  });
});