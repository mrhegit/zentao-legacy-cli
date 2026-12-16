import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheDirectory, spillText } from "../../packages/protocol-read/src/cache.js";
import {
  attachmentName,
  type ImageEntry,
  imageTable,
  richText,
  saveAttachment,
  saveStreamAttachment,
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
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("富文本转换、链接净化与无上限同源图片下载", () => {
  it("转换简单表与复杂合并表、过滤危险标签与伪协议链接，同时保留 http 与 https 链接并剥离 zentaosid", async () => {
    const html = [
      await readFile(new URL("../fixtures/legacy413/rich.html.txt", import.meta.url), "utf8"),
      '<p><a href="http://wiki.internal/doc?id=1&zentaosid=leak123">内网文档</a></p>',
      '<p><a href="https://docs.example.invalid/a?zentaosid=leak456&tab=2">外网文档</a></p>',
      '<p><a href="javascript:alert(1)">危险脚本</a></p>',
      '<p><a href="data:text/html,<h1>x</h1>">危险数据链</a></p>',
      '<p><a href="https://user:pass@evil.example/p">带凭据链接</a></p>',
    ].join("");
    const images: ImageEntry[] = [];
    const text = await richText(html, "story.spec", { site, dir, images });

    expect(text).toContain("| 编号 | 内容 |\n| --- | --- |\n| 1 | A\\|B |");
    expect(text).toContain('<td rowspan="2">甲</td><td colspan="2">乙<br>丙</td>');
    expect(text).toContain("[内网文档](http://wiki.internal/doc?id=1)");
    expect(text).toContain("[外网文档](https://docs.example.invalid/a?tab=2)");
    expect(text).not.toContain("leak123");
    expect(text).not.toContain("leak456");
    expect(text).not.toMatch(/onclick|javascript:|vbscript:|data:text\/html|user:pass/i);
    expect(images).toHaveLength(2);
    expect(images[0]).toMatchObject({
      source_type: "inline_base64",
      mime: "image/png",
      width: 1,
      height: 1,
      downloaded: true,
    });
    expect(await readFile(String(images[0].local_path))).toEqual(png);
    const table = imageTable(images);
    expect(table).toContain("1x1");
  });

  it("突破原 20 张限制：25 张同源图片按有界并发（concurrency = 3）完整下载，单张失败记 warning 不中断", async () => {
    const images: ImageEntry[] = [];
    const warnings: string[] = [];
    let active = 0;
    let peak = 0;

    const html = Array.from(
      { length: 25 },
      (_, i) => `<p><img src="/file-read-${3001 + i}.png" alt="图${i + 1}"></p>`,
    ).join("");

    const download = vi.fn(async (path: string) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      if (path === "/file-read-3010.png") {
        throw new Error("simulated network drop");
      }
      return { bytes: png, headers: new Headers({ "content-type": "image/jpg" }) };
    });

    const text = await richText(html, "bug.steps", { site, dir, images, warnings, download });
    expect(images).toHaveLength(25);
    expect(download).toHaveBeenCalledTimes(25);
    expect(peak).toBeLessThanOrEqual(3);
    expect(images.filter((i) => i.downloaded)).toHaveLength(24);
    expect(images[9]).toMatchObject({ downloaded: false, blocked_reason: "download_failed" });
    expect(warnings).toContain("IMAGE_SKIPPED: img-10 (download_failed)");
    expect(text).toContain("[原型图 #25 -> img-25]");
  });

  it("跨源图片绝不触发 download（不外发 zentaosid），支持子路径与 /data/upload/ 路径及 {id.ext} 占位符", async () => {
    const subSite = "http://192.168.1.50/zentao";
    const images: ImageEntry[] = [];
    const warnings: string[] = [];
    const download = vi.fn(async () => ({ bytes: png, headers: new Headers() }));

    const html = [
      '<p><img src="/zentao/file-read-101.png"></p>',
      "<p>占位 {102.jpg}</p>",
      '<p><img src="file-read-103.png"></p>',
      '<p><img src="/zentao/data/upload/1/202612/pic.png?t=1"></p>',
      '<p><img src="https://evil.example/track.png"></p>',
      '<p><img src="/zentao/user-logout.json"></p>',
      '<p><a href="task-view-42.html?zentaosid=dropme&tab=1">相对任务链接</a></p>',
    ].join("");

    const rendered = await richText(html, "story.spec", {
      site: subSite,
      dir,
      images,
      warnings,
      download,
    });
    expect(download).toHaveBeenCalledTimes(4);
    expect(download).toHaveBeenNthCalledWith(1, "/file-read-101.png");
    expect(download).toHaveBeenNthCalledWith(2, "/file-read-102.jpg");
    expect(download).toHaveBeenNthCalledWith(3, "/file-read-103.png");
    expect(download).toHaveBeenNthCalledWith(4, "/data/upload/1/202612/pic.png?t=1");
    expect(images[4]).toMatchObject({ downloaded: false, blocked_reason: "cross_origin" });
    expect(images[5]).toMatchObject({ downloaded: false, blocked_reason: "non_whitelisted_path" });
    expect(rendered).toContain(
      "[相对任务链接](http://192.168.1.50/zentao/task-view-42.html?tab=1)",
    );
    expect(rendered).not.toContain("dropme");
  });

  it("无效内联图优雅跳过并记 warning，saveAttachment 容忍服务端 Content-Type 与实际头不一致", async () => {
    const images: ImageEntry[] = [];
    const warnings: string[] = [];
    const text = await richText('<img src="data:text/plain;base64,aGk=">', "bug.steps", {
      site,
      dir,
      images,
      warnings,
    });
    expect(text).toContain("[已跳过内联图片 #1 -> img-1]");
    expect(warnings).toEqual(["IMAGE_SKIPPED: img-1 (unsupported_inline_format)"]);

    // 旧版 PHP 常返回 image/jpg 或 application/octet-stream，不因声明差异报错
    const saved = await saveAttachment(
      dir,
      png,
      new Headers({
        "content-type": "image/jpg",
        "content-disposition": 'filename="../../demo.bin"',
      }),
    );
    expect(saved.mime).toBe("image/png");
    expect(saved.filename).toBe("demo.png");
  });
});

describe("流式与通用附件下载（不限类型/大小、干净文件名、0600 落盘）", () => {
  it("并行下载同名附件时分别保留两份内容", async () => {
    const files = await Promise.all(
      ["附件一", "附件二"].map((text) =>
        saveStreamAttachment(new Response(text).body, "report.txt", dir),
      ),
    );
    expect(files.map((file) => basename(file.path)).sort()).toEqual(["report-2.txt", "report.txt"]);
    expect(await Promise.all(files.map((file) => readFile(file.path, "utf8")))).toEqual([
      "附件一",
      "附件二",
    ]);
  });

  it("saveStreamAttachment 流式直写任意类型附件，保留干净原文件名并避免重名覆盖", async () => {
    const chunks = [
      Buffer.from("<!DOCTYPE html><html><body>"),
      Buffer.from("测试报告".repeat(2000)),
      Buffer.from("</body></html>"),
    ];
    const full = Buffer.concat(chunks);
    const makeStream = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) controller.enqueue(c);
          controller.close();
        },
      });

    const first = await saveStreamAttachment(makeStream(), "playwright-report.html", dir);
    expect(basename(first.path)).toBe("playwright-report.html");
    expect(first.bytes).toBe(full.length);
    expect(first.mime).toBe("text/html");
    expect(first.sha256).toBe(createHash("sha256").update(full).digest("hex"));
    expect(await readFile(first.path)).toEqual(full);
    if (process.platform !== "win32") {
      expect((await stat(first.path)).mode & 0o777).toBe(0o600);
    }

    // 同名文件自动追加 -2 后缀
    const second = await saveStreamAttachment(makeStream(), "playwright-report.html", dir);
    expect(basename(second.path)).toBe("playwright-report-2.html");

    // 含大型 EXIF 头（SOF 位于 64 字节之后）的 .jpg 仍能正确识别 image/jpeg
    const exifPayload = Buffer.alloc(128, 0x00);
    const exifJpg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x82]),
      exifPayload,
      Buffer.from([0xff, 0xd9]),
    ]);
    const jpgStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(exifJpg);
        controller.close();
      },
    });
    const savedJpg = await saveStreamAttachment(jpgStream, "photo-exif.jpg", dir);
    expect(savedJpg.mime).toBe("image/jpeg");
    expect(savedJpg.bytes).toBe(exifJpg.length);

    // 流中途报错时安全关闭文件句柄并清理 .tmp（Windows 不残留垃圾文件），目标目录不存在时转为 Promise 拒绝
    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("partial-data"));
      },
      pull(controller) {
        controller.error(new Error("simulated stream drop"));
      },
    });
    await expect(saveStreamAttachment(failingStream, "broken.bin", dir)).rejects.toThrow(
      "simulated stream drop",
    );
    const remainingFiles = await readdir(dir);
    expect(remainingFiles.some((name) => name.endsWith(".tmp"))).toBe(false);

    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("hello"));
        controller.close();
      },
    });
    await expect(
      saveStreamAttachment(okStream, "no-dir.txt", join(dir, "missing-subdir")),
    ).rejects.toThrow();
  });

  it("流式下载保留各种附件内容，清理路径并按 0600 保存", async () => {
    for (const [name, content] of [
      ["repro.sh", "#!/bin/sh\necho hi\n"],
      ["diagram.svg", "<svg xmlns='http://www.w3.org/2000/svg'></svg>"],
      ["report.html", "<!DOCTYPE html><html></html>"],
      ["tool.exe", "MZ\x90\x00demo"],
    ]) {
      const saved = await saveStreamAttachment(new Response(content).body, `../../${name}`, dir);
      expect(saved.name).toBe(name);
      expect(basename(saved.path)).toBe(name);
      expect(await readFile(saved.path, "utf8")).toBe(content);
      if (process.platform !== "win32") {
        expect((await stat(saved.path)).mode & 0o777).toBe(0o600);
      }
    }
  });

  it("attachmentName 按 RFC 5987、UTF-8、GB18030 解码并清洗路径与 Windows 保留名", () => {
    expect(
      attachmentName("attachment; filename=alt.png; filename*=UTF-8''..%2F%E5%9B%BE.png"),
    ).toBe("图.png");
    expect(attachmentName(`filename="${Buffer.from("示例.png").toString("latin1")}"`)).toBe(
      "示例.png",
    );
    expect(
      attachmentName(`filename="${Buffer.from("d6d0cec4", "hex").toString("latin1")}.png"`),
    ).toBe("中文.png");
    expect(attachmentName('filename="..\\NUL.png"')).toBe("_NUL.png");
  });
});

describe("缓存目录与溢出文件（无 git check-ignore 阻断，仍禁写 .git）", () => {
  it("Git 仓库内未配置 .gitignore 的普通目录可直接写入，但 .git 目录仍被拦截", async () => {
    execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
    const customDir = join(dir, "downloads");
    const resolved = await cacheDirectory(site, customDir);
    expect(resolved).toBe(customDir);

    const saved = await saveStreamAttachment(new Response("# hello\n").body, "notes.md", resolved);
    expect(basename(saved.path)).toBe("notes.md");

    await expect(cacheDirectory(site, join(dir, ".git", "cache"))).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });

    // .zt-cache 懒清理仅删超期工具文件，保留用户自有文件
    const ztCache = await cacheDirectory(site, join(dir, ".zt-cache"));
    const spilled = await spillText(ztCache, "内容\n".repeat(100), "md");
    expect(spilled.lines).toBe(101);
    await utimes(spilled.path, 0, 0);
    await writeFile(join(ztCache, "user-keep.md"), "keep");
    await cacheDirectory(site, join(dir, ".zt-cache"));
    expect(await readdir(ztCache)).toEqual(["user-keep.md"]);
  });
});
