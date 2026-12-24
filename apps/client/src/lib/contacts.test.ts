import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contactPicker } from "./contacts";

const native = vi.hoisted(() => ({ on: false, pick: vi.fn(), names: [] as string[] }));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => native.on },
  registerPlugin: (name: string) => {
    native.names.push(name);
    return { pick: native.pick };
  },
}));

const browserContacts = (select: unknown) =>
  Object.defineProperty(navigator, "contacts", { value: { select }, configurable: true });

afterEach(() => {
  native.on = false;
  native.pick.mockReset();
  Reflect.deleteProperty(navigator, "contacts");
});

describe("APP-03 contact picker", () => {
  it("APP-03 gives no button without the plugin or the browser's picker", () => {
    expect(contactPicker()).toBeNull();
  });

  it("APP-03 asks the app's plugin on the phone", async () => {
    native.on = true;
    native.pick.mockResolvedValueOnce({ name: "Test Fake", phone: "20 000 000" });
    expect(await contactPicker()!()).toEqual({ name: "Test Fake", phone: "20 000 000" });
    expect(native.names).toEqual(["ContactPicker"]);
  });

  it("APP-03 is null when cancelled, and rejects when the plugin does", async () => {
    native.on = true;
    native.pick.mockResolvedValueOnce({ cancelled: true });
    expect(await contactPicker()!()).toBeNull();
    native.pick.mockRejectedValueOnce(new Error("no contacts app"));
    await expect(contactPicker()!()).rejects.toThrow("no contacts app");
  });

  it("APP-03 uses the browser's Contact Picker when there is one", async () => {
    const select = vi.fn(async () => [{ name: ["Test Fake"], tel: ["", "+216 20 000 000"] }]);
    browserContacts(select);
    expect(await contactPicker()!()).toEqual({ name: "Test Fake", phone: "+216 20 000 000" });
    expect(select).toHaveBeenCalledExactlyOnceWith(["name", "tel"]);
  });

  it("APP-03 browser: nothing picked is null, a contact without a number rejects", async () => {
    browserContacts(async () => []);
    expect(await contactPicker()!()).toBeNull();
    browserContacts(async () => [{ name: ["Test Fake"], tel: [] }]);
    await expect(contactPicker()!()).rejects.toThrow("no phone number");
  });

  it("APP-03 registers the plugin before super.onCreate", () => {
    const java = path.resolve(
      import.meta.dirname,
      "../../android/app/src/main/java/tn/gofast/client",
    );
    const activity = readFileSync(path.join(java, "MainActivity.java"), "utf8");
    const register = activity.indexOf("registerPlugin(ContactPickerPlugin.class)");
    expect(register).toBeGreaterThan(0);
    expect(register).toBeLessThan(activity.indexOf("super.onCreate("));
    expect(readFileSync(path.join(java, "ContactPickerPlugin.java"), "utf8")).toContain(
      '@CapacitorPlugin(name = "ContactPicker")',
    );
  });
});
