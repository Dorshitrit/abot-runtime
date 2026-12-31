import { describe, expect, test, vi } from "vitest";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";
// @ts-expect-error Browser JavaScript module.
import { configuredProviderConnections, providerUsage } from "../../web-ui/app/components/config-workspace/provider-connections.js";
import {
  createEmbeddingSetupHarness as harness,
  embeddingStatus as status,
} from "./support/embedding-saved-profiles-fixture.js";
// @ts-expect-error Browser JavaScript module.
import { renderModelSetupEntry, syncEmbeddingUsage } from "../../web-ui/app/components/config-workspace/model-setup-entry.js";

describe("Memory profile changes", () => {
  test("keeps an unapplied change visible across refresh and separates review from activation", async () => {
    let saved = { ...status, enabled: false };
    let active = { enabled: false, profileId: status.profileId };
    const review = vi.fn();
    const h = await harness({
      loadStatus: async () => ({ status: saved, usage: { active } }),
      enableMemory: async () => {
        saved = { ...saved, enabled: true };
        return { status: saved, restartRequired: true };
      },
      onReviewRestart: review,
    });
    expect(h.root.textContent).toContain("Memory is off");
    const action = () => h.element('[data-memory-action="enable"]').textContent;
    expect(action()).toContain("enable memory");
    expect(h.root.textContent).toContain("rebuild the search index");
    h.click("enable");
    await vi.waitFor(() => expect(h.root.textContent).toContain("Connection test passed"));
    expect(h.root.textContent).toContain("Memory is off until restart");
    expect(h.root.textContent).not.toContain("Disable memory");
    expect(h.root.textContent).toContain("After restart");
    expect(review).not.toHaveBeenCalled();
    await h.setup.load();
    h.click("review-restart");
    expect(review).toHaveBeenCalledOnce();
    expect(h.root.textContent).toContain("all saved changes across environments");
    active = { ...active, enabled: true };
    await h.setup.load();
    expect(h.root.textContent).toContain("Active memory");
    expect(h.root.textContent).toContain("Disable memory");
    expect(action()).toContain("save settings");
    expect(h.root.querySelector('[data-memory-action="review-restart"]')).toBeNull();
    h.choose("cpp-qwen");
    expect(action()).toContain("switch profile");
    expect(h.root.textContent).toContain("rebuild the search index");
  });

  test("saving a profile with Memory off updates the restart prompt until activation or removal", async () => {
    const initial = { ...status, enabled: false };
    let saved = initial;
    const profile = { id: "local", providerId: "cpp", model: "retrieval", label: "Local search" };
    const running = initial.embeddingProfiles.map(item => item.id).reverse();
    const usage = { active: initial, availableProfileIds: running };
    const onPendingChange = vi.fn();
    const h = await harness({
      onPendingChange,
      onReviewRestart: vi.fn(),
      loadStatus: async () => ({ status: saved, usage }),
      saveProfile: async () => {
        saved = { ...initial, embeddingProfiles: [...initial.embeddingProfiles, profile] };
        return { status: saved, profileId: profile.id };
      },
      removeProfile: async () => {
        saved = initial;
        return { status: saved };
      },
    });
    const review = () => h.root.querySelector('[data-memory-action="review-restart"]');
    expect(review()).toBeNull();
    h.fillDraft(profile.label, profile.providerId, profile.model);
    h.click("save-profile");
    await vi.waitFor(() => expect(review()).not.toBeNull());
    expect(onPendingChange).toHaveBeenLastCalledWith(true);
    expect(h.root.textContent).toContain("Restart to update profiles in Resources");
    expect(h.root.textContent).toContain("Memory is off");
    expect(h.root.textContent).not.toContain("Memory is off until restart");
    expect(h.enableMemory).not.toHaveBeenCalled();
    await h.setup.load();
    expect(review()).not.toBeNull();
    h.clickSelector('[data-memory-remove-profile="local"]');
    h.clickSelector('[data-memory-confirm-remove="local"]');
    await vi.waitFor(() => expect(review()).toBeNull());
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
    // An already-applied profile was removed. Refresh alone cannot update Resources.
    usage.availableProfileIds = [...running, "previous"];
    await h.setup.load();
    expect(review()).not.toBeNull();
    usage.availableProfileIds = running;
    await h.setup.load();
    expect(review()).toBeNull();
  });

  test("a failed post-restart fetch drops stale review actions and supports refresh without restarting again", async () => {
    const loadStatus = vi.fn().mockResolvedValueOnce({
      status, usage: { active: { ...status, enabled: false } },
    }).mockRejectedValueOnce(new Error("Temporarily offline"))
      .mockResolvedValue({ status, usage: { active: status } });
    const h = await harness({ loadStatus, onReviewRestart: vi.fn() });
    expect(h.root.textContent).toContain("Memory is off until restart");
    expect(await h.setup.load({ afterRestart: true })).toBe(false);
    expect(h.root.querySelector('[data-memory-action="review-restart"]')).toBeNull();
    expect(h.root.textContent).toContain("Temporarily offline");
    h.click("refresh");
    await vi.waitFor(() => expect(h.root.textContent).toContain("Active memory"));
    expect(h.enableMemory).not.toHaveBeenCalled();
  });

  test("distinguishes disabling from the current active owner and protects Resources-only profiles", async () => {
    const h = await harness({
      loadStatus: async () => ({
        status: { ...status, enabled: false },
        usage: { active: status, resourceProfileIds: ["cpp-qwen"] },
      }),
    });
    expect(h.root.textContent).toContain("Memory is on until restart");
    expect(h.root.textContent).not.toContain("Memory is off");
    expect(h.element('[data-memory-saved-profile="cpp-qwen"]').textContent).toContain("Resources");
    const remove = h.element('[data-memory-remove-profile="cpp-qwen"]');
    expect(remove.disabled).toBe(true);
    expect(remove.attributes.get("title")).toContain("Resources");
    expect(h.element('[data-memory-remove-profile="ollama-qwen"]').disabled).toBe(false);
    h.clickSelector('[data-memory-remove-profile="cpp-qwen"]');
    expect(h.root.querySelector("[data-memory-confirm-remove]")).toBeNull();
  });

  test("unknown Resources usage disables removal but allows selecting, testing and saving", async () => {
    const h = await harness({
      loadStatus: async () => ({ status, usage: { active: status, resourcesVerified: false } }),
    });
    h.choose("cpp-qwen");
    expect(h.element('[data-memory-remove-profile="cpp-qwen"]').disabled).toBe(true);
    expect(h.root.textContent).toContain("Cannot verify");
    expect(h.element('[data-memory-action="enable"]').disabled).toBe(false);
    h.newProfile();
    expect(h.element('[data-memory-action="save-profile"]').disabled).toBe(false);
  });

  test("resuming onboarding adopts the first configured profile instead of retaining an empty profile form", async () => {
    const resumed = { ...status, profileId: "ollama-qwen", providerId: "ollama", model: "qwen3-embedding:0.6b" };
    const loadStatus = vi.fn()
      .mockResolvedValueOnce({ status: { enabled: false, providers: status.providers, embeddingProfiles: [] } })
      .mockResolvedValue({ status: resumed, usage: { active: resumed } });
    const h = await harness({ loadStatus });
    expect(h.root.querySelector('[data-memory-action="save-profile"]')).not.toBeNull();
    await h.setup.load();
    expect(h.element('[data-memory-saved-profile="ollama-qwen"]').getAttribute("aria-pressed")).toBe("true");
    expect(h.field("provider").value).toBe(resumed.providerId);
    expect(h.field("model").value).toBe(resumed.model);
    expect(h.root.querySelector('[data-memory-action="save-profile"]')).toBeNull();
    expect(h.root.querySelector("[data-memory-new-profile]")).not.toBeNull();

    h.choose("cpp-qwen");
    await h.setup.refreshUsage();
    expect(h.field("provider").value).toBe("cpp");
    expect(h.element('[data-memory-saved-profile="cpp-qwen"]').getAttribute("aria-pressed")).toBe("true");
    expect(h.enableMemory).not.toHaveBeenCalled();
  });

  test("refresh keeps an actual first-profile draft until a canonical reload", async () => {
    const loadStatus = vi.fn()
      .mockResolvedValueOnce({ status: { enabled: false, providers: status.providers, embeddingProfiles: [] } })
      .mockResolvedValue({ status });
    const h = await harness({ loadStatus });
    h.input("profile-label", "Draft");
    h.field("provider").value = "ollama";
    h.field("provider").dispatch("change");
    h.input("model", "manual");
    await h.setup.load();
    expect(h.field("profile-label").value).toBe("Draft");
    expect(h.field("model").value).toBe("manual");
    expect(h.field("provider").value).toBe("ollama");
    await h.setup.load({ preserveInputs: false });
    expect(h.field("model").value).toBe(status.model);
    expect(h.field("provider").value).toBe(status.providerId);
    expect(h.saveProfile).not.toHaveBeenCalled();
  });

  test("status refresh keeps an open profile draft and cancellation restores the chosen card", async () => {
    const h = await harness();
    h.choose("cpp-qwen");
    h.fillDraft("Private", "ollama", "manual");
    await h.setup.load();
    expect(h.element("[data-memory-dialog]").open).toBe(true);
    expect(h.field("profile-label").value).toBe("Private");
    expect(h.field("provider").value).toBe("ollama");
    expect(h.field("model").value).toBe("manual");
    h.clickSelector("[data-memory-dialog-close]");
    expect(h.element('[data-memory-saved-profile="cpp-qwen"]').getAttribute("aria-pressed")).toBe("true");
  });

  test.each(["picked", "typed", "unselected"])("drops stale choices on failed rediscovery (%s model)", async (source) => {
    const h = await harness();
    h.newProfile();
    h.input("profile-label", "Local");
    h.field("provider").value = "ollama";
    h.field("provider").dispatch("change");
    h.discoverModels.mockResolvedValueOnce({ catalog: { supported: true, models: ["local-embed"] } })
      .mockRejectedValueOnce(new Error("Server offline"));
    const choiceSelector = '[data-runtime-setup-field="memory-choice"]';
    h.click("discover");
    await vi.waitFor(() => expect(h.root.querySelector(choiceSelector)).not.toBeNull());
    if (source !== "unselected") {
      const choice = h.element(choiceSelector);
      Object.assign(choice, { checked: true });
      choice.dispatch("change");
      expect(h.field("model").value).toBe("local-embed");
    }
    if (source === "typed") h.input("model", "local-embed");
    h.click("discover");
    await vi.waitFor(() => expect(h.root.textContent).toContain("Server offline"));
    expect(h.root.querySelector(choiceSelector)).toBeNull();
    expect(h.field("model").value).toBe(source === "typed" ? "local-embed" : "");
    expect(h.field("profile-label").value).toBe("Local");
    expect(h.saveProfile).not.toHaveBeenCalled();
  });

  test("successful rediscovery keeps a selected model only while it remains in the catalog", async () => {
    const h = await harness();
    h.newProfile();
    h.field("provider").value = "ollama";
    h.field("provider").dispatch("change");
    h.discoverModels
      .mockResolvedValueOnce({ catalog: { supported: true, models: ["a"] } })
      .mockResolvedValueOnce({ catalog: { supported: true, models: ["a", "b"] } })
      .mockResolvedValueOnce({ catalog: { supported: true, models: ["b"] } });
    const choices = () => h.root.querySelectorAll('[data-runtime-setup-field="memory-choice"]');
    h.click("discover");
    await vi.waitFor(() => expect(choices()).toHaveLength(1));
    const choice = choices()[0]!;
    Object.assign(choice, { checked: true });
    choice.dispatch("change");
    h.click("discover");
    await vi.waitFor(() => expect(choices()).toHaveLength(2));
    expect(h.field("model").value).toBe("a");
    h.click("discover");
    await vi.waitFor(() => expect(choices()).toHaveLength(1));
    expect(choices()[0]!.value).toBe("b");
    expect(h.field("model").value).toBe("");
  });

  test("connects each suggestion to the editable field and clears both on provider change", async () => {
    const h = await harness();
    h.newProfile();
    h.input("profile-label", "Private search");
    expect(h.root.querySelector('[data-memory-action="discover"]')).toBeNull();
    expect(h.root.textContent).toContain("Enter the model ID manually");
    expect(h.field("model").getAttribute("placeholder")).not.toContain("discover");
    h.field("provider").value = "ollama";
    h.field("provider").dispatch("change");
    expect(h.root.textContent).not.toContain("Enter the model ID manually");
    h.discoverModels.mockResolvedValue({ catalog: { models: ["a", "b"], supported: true } });
    h.click("discover");
    await vi.waitFor(() => expect(h.root.querySelectorAll('[data-runtime-setup-field="memory-choice"]')).toHaveLength(2));
    expect(h.field("model").value).toBe("");
    const choice = h.root.querySelectorAll('[data-runtime-setup-field="memory-choice"]')[1]!;
    Object.assign(choice, { checked: true });
    choice.dispatch("change");
    expect(h.field("model").value).toBe("b");
    h.input("model", "manual");
    expect(choice).toHaveProperty("checked", false);
    h.field("provider").value = "cpp";
    h.field("provider").dispatch("change");
    expect(h.field("provider").value).toBe("cpp");
    expect(h.root.querySelector('[data-memory-action="discover"]')).toBeNull();
    expect(h.field("profile-label").value).toBe("Private search");
    expect(h.field("model").value).toBe("");
    expect(h.root.querySelector('[data-runtime-setup-field="memory-choice"]')).toBeNull();
    expect(h.saveProfile).not.toHaveBeenCalled();
  });

  test("models shows the same name, model and connection as Memory with a route to Setup", () => {
    const runtime = { config: { models: {
      providers: { local: { type: "ollama" } },
      embeddingProfiles: { "embedding-uuid": { provider: "local", model: "index-only", label: "My <search>" } },
    } } };
    const html = renderModelSetupEntry(runtime, []);
    expect(html).toContain("My &lt;search&gt;");
    expect(html).toContain("index-only");
    expect(html).toContain("local");
    const panel = new FakeElement("section", { activeElement: null } as FakeDocument);
    panel.innerHTML = html;
    expect(panel.textContent).not.toContain("embedding-uuid");
    expect(html).toContain('data-config-action="memory-setup"');
    syncEmbeddingUsage(panel, (id: string) => id === "embedding-uuid" ? ["Active memory", "Resources"] : []);
    expect(panel.querySelector("[data-embedding-usage]")?.textContent).toBe("Active memory · Resources");
    const [connection] = configuredProviderConnections(runtime, []);
    expect(providerUsage(connection)).toContain("My <search>");
    expect(providerUsage(connection)).not.toContain("embedding-uuid");
  });
});
