// BF_CLIENT_IOS_SIGN_IN_ONLY_v1 - App Review 3.1.1: the iPhone app is sign-in for existing clients, with no sign-up.
import { describe, it, expect, vi } from "vitest";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { readFileSync } from "node:fs";

vi.mock("@/components/PhoneOTPInline", () => ({ default: (): null => null }));
vi.mock("@/lib/platform", async (orig) => ({ ...(await orig<any>()), signInOnly: () => true }));

describe("iOS app: sign-in only", () => {
  it("the landing page is a client sign-in, with no 'start your application' wording", async () => {
    const { default: LandingPage } = await import("@/pages/LandingPage");
    const { container } = render(<MemoryRouter><LandingPage /></MemoryRouter>);
    expect(container.textContent).toContain("Client sign-in");
    expect(container.textContent).not.toMatch(/start your application|five minutes to start/i);
  });
  it("a number with no file is not given a new application in the iOS app", () => {
    const src = readFileSync("src/components/PhoneOTPInline.tsx", "utf8");
    const i = src.indexOf("if (signInOnly()) {"), j = src.indexOf("API_BASE + '/api/public/application/start'");
    expect(i).toBeGreaterThan(0);
    expect(i).toBeLessThan(j);
    expect(src).toContain("setPhase('noaccount')");
  });
});
