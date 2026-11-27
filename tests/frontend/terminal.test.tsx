import { fireEvent, render, screen } from "@testing-library/react";
import { createDemoExecutionService } from "../../apps/trading-terminal/lib/demo-service";

jest.mock("../../apps/trading-terminal/app/chart", () => ({ Chart: () => null, timeframes: ["15m"] }));
const { Terminal } = require("../../apps/trading-terminal/app/terminal") as typeof import("../../apps/trading-terminal/app/terminal");
Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: () => "unit-test-request" });

test("does not display an execution or position until the mock acknowledges it", async () => {
  let acknowledge!: () => void;
  const service = createDemoExecutionService(() => new Promise<void>(resolve => { acknowledge = resolve; }));
  render(<Terminal adapter={service} />);
  fireEvent.change(screen.getByLabelText("Quantity (base units)"), { target: { value: "1000" } });
  fireEvent.click(screen.getByRole("button", { name: "Review order" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm demo order" }));
  expect(screen.getByText("Waiting for mock execution confirmation")).toBeInTheDocument();
  expect(screen.getByText("No open demo positions")).toBeInTheDocument();
  expect(screen.queryByText("Demo execution confirmed")).not.toBeInTheDocument();
  acknowledge();
  expect(await screen.findByText("Demo execution confirmed")).toBeInTheDocument();
  expect(screen.getByText("DEMO-P-1")).toBeInTheDocument();
});

test("stale quotes and unapproved pending orders disable review", () => {
  render(<Terminal />);
  fireEvent.click(screen.getByRole("button", { name: /GBP\/USD/ }));
  expect(screen.getByRole("button", { name: "Review order" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /EUR\/USD/ }));
  fireEvent.change(screen.getByLabelText("Order type"), { target: { value: "Pending" } });
  expect(screen.getByRole("button", { name: "Review order" })).toBeDisabled();
});

test("an interrupted response is resolved through the original idempotency key", async () => {
  const mock = createDemoExecutionService();
  const adapter = {
    ...mock,
    async submit(command: Parameters<typeof mock.submit>[0]) {
      await mock.submit(command);
      throw new Error("Simulated response loss");
    },
  };
  render(<Terminal adapter={adapter} />);
  fireEvent.change(screen.getByLabelText("Quantity (base units)"), { target: { value: "25" } });
  fireEvent.click(screen.getByRole("button", { name: "Review order" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm demo order" }));
  expect(await screen.findByText("Order outcome unknown")).toBeInTheDocument();
  expect(screen.queryByText("Demo execution confirmed")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Review order" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Check status" }));
  expect(await screen.findByText("Demo execution confirmed")).toBeInTheDocument();
  expect(mock.snapshot().fills).toHaveLength(1);
});