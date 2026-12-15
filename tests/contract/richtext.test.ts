import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cacheDirectory,
  ensureGitIgnoredIfInsideRepo,
  spillText,
} from "../../packages/protocol-read/src/cache.js";
import {
  attachmentName,
  type ImageEntry,
  imageTable,
  richText,
  saveAttachment,
  saveFileAttachment,
} from "../../packages/protocol-read/src/richtext.js";

const site = "https://zentao.example.invalid";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ztcli-rich-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("简单表转换为 GFM，合并表仅保留安全 HTML，未启用远程下载时仍提取内联图片", async () => {
  const html = await readFile(
    new URL("../fixtures/legacy413/rich.html.txt", import.meta.url),
    "utf8",
  );
  const images: ImageEntry[] = [];
  const text = await richText(html, "story.spec", { site, dir, images });
  expect(text).toContain("| 编号 | 内容 |\n| --- | --- |\n| 1 | A\\|B |");
  expect(text).toContain('<td rowspan="2">甲</td><td colspan="2">乙<br>丙</td>');
  expect(text).toContain("戊<br>己");
  expect(text).not.toMatch(
    /onclick|不应输出|javascript|vbscript|base64|iVBOR|width=|style=|<div|<a /i,
  );
  expect(text).toContain("[原型图 #1 -> img-1]");
  expect(images).toHaveLength(2);
  expect(images[0]).toMatchObject({
    source_type: "inline_base64",
    anchor_id: "img-1",
    mime: "image/png",
    width: 1,
    height: 1,
    bytes: png.length,
    downloaded: true,
    blocked_reason: null,
    alt: "示例图",
    nearby_heading: "示例标题",
  });
  expect(images[1]).toMatchObject({
    source_type: "remote_file_read",
    downloaded: false,
    local_path: null,
    blocked_reason: null,
  });
  expect(await readFile(String(images[0].local_path))).toEqual(png);
  const table = imageTable(images);
  expect(table).toContain("尺寸/大小");
  expect(table).toContain("邻近标题/说明");
  expect(table).toContain("1x1");
  expect(table).toContain(String(images[0].local_path));
});

it("外链或非白名单图片禁止下载但不中断正文解析，保留原始后缀并兼容 {id.ext} 占位符", async () => {
  const images: ImageEntry[] = [];
  const warnings: string[] = [];
  const download = vi.fn(async () => ({ bytes: png, headers: new Headers() }));
  const options = { site, dir, images, warnings, download };

  const html = [
    "<p><strong>核心界面说明</strong></p>",
    '<p>保留正文<img src="/file-read-1001.png"></p>',
    "<p>兼容占位 {1002.png}</p>",
    '<p><img src="https://zentao.example.invalid:444/file-read-1001.html"></p>',
    '<p><img src="/user-logout.json"></p>',
  ].join("");
  const text = await richText(html, "story.spec", options);

  expect(text).toContain("保留正文");
  expect(text).toContain("[原型图 #1 -> img-1]");
  expect(text).toContain("[原型图 #2 -> img-2]");
  expect(text).toContain("[已拦截外部/非白名单图片 #3 -> img-3]");
  expect(text).toContain("[已拦截外部/非白名单图片 #4 -> img-4]");
  expect(download).toHaveBeenCalledTimes(2);
  expect(download).toHaveBeenNthCalledWith(1, "/file-read-1001.png", 10 * 1024 * 1024);
  expect(download).toHaveBeenNthCalledWith(2, "/file-read-1002.png", 10 * 1024 * 1024);
  expect(images[0]?.nearby_heading).toBe("核心界面说明");
  expect(images[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(images[2]).toMatchObject({
    downloaded: false,
    local_path: null,
    blocked_reason: "cross_origin",
  });
  expect(images[3]).toMatchObject({
    downloaded: false,
    local_path: null,
    blocked_reason: "non_whitelisted_path",
  });
  expect(warnings).toEqual([
    "IMAGE_BLOCKED: img-3 (cross_origin)",
    "IMAGE_BLOCKED: img-4 (non_whitelisted_path)",
  ]);

  images[0].bytes = 30 * 1024 * 1024 - 1;
  images[1].bytes = 0;
  await expect(
    richText('<img src="file-read-1001.png">', "story.spec", options),
  ).rejects.toMatchObject({ code: "POLICY_DENIED" });
  expect(download).toHaveBeenLastCalledWith("/file-read-1001.png", 1);
  images.length = 20;
  await expect(
    richText('<img src="/file-read-1001.png">', "story.spec", options),
  ).rejects.toMatchObject({ code: "POLICY_DENIED" });
});

it("拒绝 SVG、伪装可执行文件、超限附件与伪造图片类型", async () => {
  for (const src of ["data:image/png;base64,TVqQAAMAAAA=", "data:image/svg+xml;base64,PHN2Zz4="]) {
    await expect(
      richText(`<img src="${src}">`, "bug.steps", { site, dir, images: [] }),
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });
  }
  await expect(
    saveAttachment(dir, Buffer.alloc(10 * 1024 * 1024 + 1), new Headers()),
  ).rejects.toMatchObject({ code: "POLICY_DENIED" });
  await expect(
    saveAttachment(dir, png, new Headers({ "content-type": "image/jpeg" })),
  ).rejects.toMatchObject({ code: "POLICY_DENIED" });
  expect(await readdir(dir)).toEqual([]);
});

it("saveFileAttachment 放行安全文档与图片并硬拒脚本、HTML/SVG 与可执行魔数", async () => {
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8");
  const savedPdf = await saveFileAttachment(pdf, "需求规格说明书.pdf", dir);
  expect(savedPdf).toMatchObject({
    name: "需求规格说明书.pdf",
    mime: "application/pdf",
    bytes: pdf.length,
  });
  expect(savedPdf.sha256).toMatch(/^[a-f0-9]{64}$/);
  if (process.platform !== "win32") expect((await stat(savedPdf.path)).mode & 0o777).toBe(0o600);

  const savedPng = await saveFileAttachment(png, "界面截图.png", dir);
  expect(savedPng.mime).toBe("image/png");

  for (const badName of ["run.exe", "a.bat", "p.ps1", "s.sh", "page.html", "icon.svg", "x.js"]) {
    await expect(saveFileAttachment(Buffer.from("safe text"), badName, dir)).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
  }
  for (const badBytes of [
    Buffer.from("MZ\x90\x00"),
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]),
    Buffer.from("#!/bin/sh\necho hi"),
    Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
    Buffer.from("<!DOCTYPE html><html></html>"),
  ]) {
    await expect(saveFileAttachment(badBytes, "report.txt", dir)).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
  }
});

it("按 RFC 5987、UTF-8、GB18030 解码文件名，剥离路径并处理 Windows 设备名", async () => {
  expect(attachmentName("attachment; filename=alt.png; filename*=UTF-8''..%2F%E5%9B%BE.png")).toBe(
    "图.png",
  );
  expect(attachmentName(`filename="${Buffer.from("示例.png").toString("latin1")}"`)).toBe(
    "示例.png",
  );
  expect(
    attachmentName(`filename="${Buffer.from("d6d0cec4", "hex").toString("latin1")}.png"`),
  ).toBe("中文.png");
  expect(attachmentName('filename="..\\NUL.png"')).toBe("_NUL.png");
  const file = await saveAttachment(
    dir,
    png,
    new Headers({ "content-disposition": 'attachment; filename="../../demo.exe"' }),
  );
  expect(file.filename).toBe("demo.png");
});

it("仓库内任意未忽略路径均拒写，spillText 支持 md/json 并返回行数与字节数", async () => {
  execFileSync("git", ["init", "-q"], {
    cwd: dir,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  // 非 .zt-cache 的普通子目录同样受 .gitignore 强校验约束。
  const unignored = join(dir, "custom-cache");
  await expect(cacheDirectory(site, unignored)).rejects.toMatchObject({
    code: "GITIGNORE_MISSING",
  });
  await expect(ensureGitIgnoredIfInsideRepo(join(dir, "draft.md"))).rejects.toMatchObject({
    code: "GITIGNORE_MISSING",
  });

  const target = join(dir, ".zt-cache");
  await expect(cacheDirectory(site, target)).rejects.toMatchObject({ code: "GITIGNORE_MISSING" });
  await writeFile(join(dir, ".gitignore"), ".zt-cache/\nignored-dir/\n");
  await expect(ensureGitIgnoredIfInsideRepo(join(dir, "ignored-dir", "draft.md"))).resolves.toBe(
    undefined,
  );

  const cache = await cacheDirectory(site, target);
  const text = "测试\n".repeat(4500);
  const spilledMd = await spillText(cache, text, "md");
  expect(spilledMd.path.endsWith("-spill.md")).toBe(true);
  expect(spilledMd.lines).toBe(text.split("\n").length);
  expect(spilledMd.bytes).toBe(Buffer.byteLength(text, "utf8"));
  expect(await readFile(spilledMd.path, "utf8")).toBe(text);

  const jsonContent = JSON.stringify({ ok: true, items: [1, 2] }, null, 2);
  const spilledJson = await spillText(cache, jsonContent, "json");
  expect(spilledJson.path.endsWith("-spill.json")).toBe(true);
  expect(await readFile(spilledJson.path, "utf8")).toBe(jsonContent);

  if (process.platform !== "win32") expect((await stat(spilledMd.path)).mode & 0o777).toBe(0o600);
  await utimes(spilledMd.path, 0, 0);
  await utimes(spilledJson.path, 0, 0);
  await writeFile(join(cache, "保留.md"), text);
  await cacheDirectory(site, target);
  expect(await readdir(cache)).toEqual(["保留.md"]);
  // 合并后的单次 git rev-parse 仍必须拦截 .git 元数据目录
  await expect(
    ensureGitIgnoredIfInsideRepo(join(dir, ".git", "hooks-cache"), true),
  ).rejects.toMatchObject({ code: "GITIGNORE_MISSING" });
});

it("多图下载采用有界并发（concurrency = 3）并按 DOM 顺序输出，预扣预算严防并发超限", async () => {
  const images: ImageEntry[] = [];
  let active = 0;
  let peak = 0;
  const html = Array.from(
    { length: 7 },
    (_, i) => `<p><img src="/file-read-${2001 + i}.png" alt="图${i + 1}"></p>`,
  ).join("");
  const download = vi.fn(async (path: string) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, path.endsWith("2001.png") ? 30 : 10));
    active--;
    return { bytes: png, headers: new Headers({ "content-type": "image/png" }) };
  });

  const md = await richText(html, "story.spec", { site, dir, images, download });
  expect(download).toHaveBeenCalledTimes(7);
  expect(peak).toBeGreaterThanOrEqual(2);
  expect(peak).toBeLessThanOrEqual(3);
  expect(images).toHaveLength(7);
  expect(images.map((img) => img.anchor_id)).toEqual([
    "img-1",
    "img-2",
    "img-3",
    "img-4",
    "img-5",
    "img-6",
    "img-7",
  ]);
  expect(images.map((img) => img.alt)).toEqual(["图1", "图2", "图3", "图4", "图5", "图6", "图7"]);
  expect(images.every((img) => img.downloaded && img.bytes === png.length)).toBe(true);
  expect(md).toContain("[原型图 #1 -> img-1]");
  expect(md).toContain("[原型图 #7 -> img-7]");
});
