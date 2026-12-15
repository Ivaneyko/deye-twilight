import { expect, test } from "bun:test";
import { buildSchedule, extractHtmls, parseDay } from "../src/outages.ts";
import { kyivTime, kyivToEpoch } from "../src/time.ts";

const html = (date: string, line: string) =>
  `<div><p><b>Графік погодинних відключень на ${date}</b></p>\n<p><b>Інформація станом на 22:51 14.12.2026</b></p>\n<p>${line}</p></div>`;

test("розбирає інтервали черги за київським часом", () => {
  const d = parseDay(html("15.12.2026", "Група 2.2. Електроенергії немає з 06:00 до 09:30, з 12:30 до 15:00."), "2.2")!;
  expect(d.updatedAt).toBe("22:51 14.12.2026");
  expect(d.outages.map((o) => [kyivTime(o.start), kyivTime(o.end)])).toEqual([
    ["06:00", "09:30"],
    ["12:30", "15:00"],
  ]);
  expect(new Date(d.outages[0]!.start).toISOString()).toBe("2026-12-15T04:00:00.000Z");
});

test("склеює відключення через північ", () => {
  const s = buildSchedule(
    [
      html("14.12.2026", "Група 2.2. Електроенергії немає з 22:00 до 24:00."),
      html("15.12.2026", "Група 2.2. Електроенергії немає з 00:00 до 02:00."),
    ],
    "2.2",
    "2026-12-14",
  );
  expect(s.outages).toHaveLength(1);
  expect(s.knownUntil).toBe(kyivToEpoch("2026-12-16"));
});

test("відрізняє 'світло є' від нерозпізнаного тексту", () => {
  expect(parseDay(html("15.12.2026", "Група 2.2. Електроенергія є."), "2.2")!.outages).toEqual([]);
  expect(() => parseDay(html("15.12.2026", "Група 2.2. Щось нове."), "2.2")).toThrow();
  expect(() => parseDay(html("15.12.2026", "Група 1.1. Електроенергія є."), "2.2")).toThrow();
});

test("вчорашній графік не вважається сьогоднішнім", () => {
  const s = buildSchedule([html("14.12.2026", "Група 2.2. Електроенергія є.")], "2.2", "2026-12-15");
  expect(s.days).toEqual([]);
  expect(s.knownUntil).toBe(kyivToEpoch("2026-12-15"));
});

test("літній і зимовий час", () => {
  expect(new Date(kyivToEpoch("2026-07-01", 600)).toISOString()).toBe("2026-07-01T07:00:00.000Z");
  expect(new Date(kyivToEpoch("2026-10-25", 600)).toISOString()).toBe("2026-10-25T08:00:00.000Z");
});

test("приймає обидва формати відповіді API", () => {
  const menus = [{ menuItems: [{ name: "Today", rawHtml: "a" }, { name: "Arhiv", rawHtml: "x" }, { name: "Tomorrow", rawHtml: null }] }];
  expect(extractHtmls(menus)).toEqual(["a"]);
  expect(extractHtmls({ "hydra:member": menus })).toEqual(["a"]);
  expect(() => extractHtmls({ error: 1 })).toThrow();
});
