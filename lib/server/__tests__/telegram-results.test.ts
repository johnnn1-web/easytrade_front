/** "✅ Natijalar" topic: which events are posted and what the post says. Pure formatters, no network. */
import { formatDexResultPost, isDexSuccess } from "../dex/telegram-format";
import { isSuccessEvent } from "../signal-engine/telegram-format";
import { messageLink } from "../services/telegram.service";

jest.mock("mongoose", () => ({ __esModule: true, default: { connection: { readyState: 0 } } }));
jest.mock("../models/TelegramTopic", () => ({ TelegramTopicRecord: {} }));

describe("results topic", () => {
  it("engine: TP hits always, other closes only in profit, losses never", () => {
    expect(isSuccessEvent("tp1", null)).toBe(true);
    expect(isSuccessEvent("tp2", 2.5)).toBe(true);
    expect(isSuccessEvent("trail", 1.2)).toBe(true);
    expect(isSuccessEvent("be", 0.4)).toBe(true);
    expect(isSuccessEvent("be", 0)).toBe(false);
    expect(isSuccessEvent("timeout", -0.3)).toBe(false);
    expect(isSuccessEvent("sl", -1)).toBe(false);
    expect(isSuccessEvent("filled", null)).toBe(false);
  });

  it("dex: same rule on result %", () => {
    expect(isDexSuccess("tp1", null)).toBe(true);
    expect(isDexSuccess("trail", 35)).toBe(true);
    expect(isDexSuccess("timeout", -4)).toBe(false);
    expect(isDexSuccess("rug", -60)).toBe(false);
    expect(isDexSuccess("sl", -12)).toBe(false);
  });

  it("dex post carries the result and a link to the signal; a loss gives no post", () => {
    const link = messageLink("-1005912345678", 42);
    expect(link).toBe("https://t.me/c/5912345678/42");
    const post = formatDexResultPost("WIF", "migration", "trail", 0.0123, { resultPct: 48.2, resultR: 2.4 }, null, link)!;
    expect(post).toContain("$WIF");
    expect(post).toContain("+48.2%");
    expect(post).toContain("+2.40R");
    expect(post).toContain("MIGRATION FLUSH");
    expect(post).toContain(link!);
    expect(formatDexResultPost("WIF", "migration", "sl", 0.01, { resultPct: -12, resultR: -1 }, null, link)).toBeNull();
  });

  it("message links: supergroup and public channel, nothing for a private chat", () => {
    expect(messageLink("@mychan", 7)).toBe("https://t.me/mychan/7");
    expect(messageLink("12345", 7)).toBeNull();
    expect(messageLink("-1005912345678", null)).toBeNull();
  });
});

