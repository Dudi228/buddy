import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");
const webDir = join(root, "desktop", "out");
const electronDir = join(root, "desktop", "node_modules", "electron");
const wav = join(import.meta.dirname, "fixtures", "speech.wav");
const origin = "http://127.0.0.1:8080";
const demoSlowMo = process.env.BUDDY_E2E_DEMO === "1" ? 150 : 0;
const videoDir = process.env.BUDDY_E2E_VIDEO_DIR;

async function demoPause(): Promise<void> {
  if (demoSlowMo)
    await new Promise((resolvePause) => setTimeout(resolvePause, demoSlowMo));
}

async function closeBuddy(
  app: ElectronApplication | undefined,
  scenarioIds: string,
): Promise<void> {
  if (!app) return;
  const video = videoDir ? app.windows()[0]?.video() : undefined;
  await app.close();
  if (videoDir && video) {
    await video.saveAs(join(videoDir, `e2e-${scenarioIds}.webm`));
    await video.delete();
  }
}

function electronExecutable(): string {
  return process.platform === "darwin"
    ? join(electronDir, "dist", "Electron.app", "Contents", "MacOS", "Electron")
    : join(electronDir, "dist", "electron");
}

async function portIsFree(): Promise<boolean> {
  return new Promise((resolveFree) => {
    const socket = createConnection({ host: "127.0.0.1", port: 8080 });
    socket.once("connect", () => {
      socket.destroy();
      resolveFree(false);
    });
    socket.once("error", () => resolveFree(true));
  });
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/healthz`);
      if (response.ok) return;
    } catch {
      /* The process is still starting. */
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error("Go service did not become ready within 8 seconds");
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveExit();
    }, 2_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

async function startGo(
  scratch: string,
  env: Record<string, string> = {},
): Promise<ChildProcess> {
  if (!(await portIsFree()))
    throw new Error("127.0.0.1:8080 is already in use");
  const binary = join(scratch, "buddy-server");
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], {
    cwd: join(root, "server"),
    stdio: "pipe",
  });
  const child = spawn(binary, ["-web", webDir], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.setEncoding("utf8");
  try {
    await waitForHealth();
    return child;
  } catch (error) {
    await stopProcess(child);
    throw error;
  }
}

async function launchBuddy(userDataDir: string): Promise<ElectronApplication> {
  const app = await electron.launch({
    executablePath: electronExecutable(),
    slowMo: demoSlowMo,
    args: [
      join(root, "desktop"),
      "--enable-sandbox",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${wav}`,
      `--user-data-dir=${userDataDir}`,
    ],
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" },
    ...(videoDir
      ? { recordVideo: { dir: videoDir, size: { width: 1280, height: 720 } } }
      : {}),
  });
  const args = app.process().spawnargs;
  expect(args, "Electron must run with sandbox enabled").toContain(
    "--enable-sandbox",
  );
  expect(args.join(" ")).not.toMatch(/--(?:no|disable)-sandbox/);
  await demoPause();
  return app;
}

test("[SD-001][SD-002][SD-005] sends one voice turn after Space keyup through Go", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await expect(page).toHaveTitle("Buddy");
    await expect(
      page.getByText("Чтобы начать, скажите что-нибудь по-английски."),
    ).toBeVisible();

    await expect(
      page.getByText(
        "Во время записи аудио и текст диалога передаются в Groq для распознавания и подготовки ответа.",
      ),
    ).toBeVisible();
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) turns.push(request.method());
    });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.waitForTimeout(150);
    expect(turns).toEqual([]);
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    await response;
    expect(turns).toEqual(["POST"]);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText.indexOf("I like to practice English")).toBeLessThan(
      conversationText.indexOf("That sounds great!"),
    );
  } finally {
    await closeBuddy(app, "SD-001-SD-002-SD-005");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-006] sends ordered history on the second voice turn", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies"))
        requests.push(request.method());
    });

    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    const firstResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/replies") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    await firstResponse;
    await expect(page.getByText("That sounds great!")).toBeVisible();

    const secondResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/replies") && response.status() === 200,
    );
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    const secondResult = await secondResponse;

    expect(requests).toHaveLength(2);
    expect(await secondResult.headerValue("x-e2e-history")).toBe(
      JSON.stringify([
        { role: "user", text: "I like to practice English" },
        { role: "buddy", text: "That sounds great!" },
      ]),
    );
    await expect(
      page.getByText("I remember your English practice."),
    ).toBeVisible();
    await expect(page.getByText("I like to practice English")).toHaveCount(2);
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText.indexOf("I like to practice English")).toBeLessThan(
      conversationText.indexOf("That sounds great!"),
    );
    expect(conversationText.indexOf("That sounds great!")).toBeLessThan(
      conversationText.indexOf("I remember your English practice."),
    );
  } finally {
    await closeBuddy(app, "SD-006");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-003] sends a non-empty recording from the screen button", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    const response = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
    );
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await response;
    expect(turns).toEqual(["POST"]);
  } finally {
    await closeBuddy(app, "SD-003");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-004] rejects no-byte recording without POST", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      class EmptyRecorder {
        state = "inactive";
        mimeType = "audio/webm";
        stream: MediaStream;
        onstop: (() => void) | null = null;
        constructor(stream: MediaStream) {
          this.stream = stream;
        }
        start() {
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
          this.onstop?.();
        }
      }
      (
        window as unknown as { MediaRecorder: typeof EmptyRecorder }
      ).MediaRecorder = EmptyRecorder;
    });
    await page.reload();
    const turns: string[] = [];
    page.on("request", (request) => {
      if (
        request.url().includes("/v1/transcribe") ||
        request.url().endsWith("/v1/replies")
      )
        turns.push(request.method());
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(
      page.getByText("Не удалось записать звук. Попробуйте ещё раз."),
    ).toBeVisible();
    expect(turns).toEqual([]);
  } finally {
    await closeBuddy(app, "SD-004");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-007] retries the same failed turn without duplicating history", async () => {
  process.env.BUDDY_E2E_RETRY_SECOND = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const statuses: number[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith("/v1/transcribe"))
        statuses.push(response.status());
    });
    const sendRecording = async () => {
      await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
      await page.keyboard.down("Space");
      await expect(
        page.getByRole("button", { name: "Остановить и отправить" }),
      ).toBeVisible();
      await page.keyboard.up("Space");
    };
    const transcript = page.getByText("I like to practice English", {
      exact: true,
    });
    const firstReply = page.getByText("That sounds great!", { exact: true });
    await sendRecording();
    await expect(firstReply).toBeVisible();
    await sendRecording();
    const retry = page.getByRole("button", { name: "Повторить" });
    await expect(retry).toBeVisible();
    await expect(transcript).toHaveCount(1);
    await expect(firstReply).toBeVisible();
    await retry.click();
    // The Go fake only accepts the retry if the audio digest matches the failed recording.
    await expect(
      page.getByText("I remember your English practice.", { exact: true }),
    ).toHaveCount(1);
    await expect(transcript).toHaveCount(2);
    await expect(firstReply).toHaveCount(1);
    expect(statuses).toEqual([200, 504, 200]);
  } finally {
    delete process.env.BUDDY_E2E_RETRY_SECOND;
    await closeBuddy(app, "SD-007");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-008] offers a new recording for an empty transcript", async () => {
  process.env.BUDDY_E2E_EMPTY_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let posts = 0;
    let replies = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/transcribe")) posts += 1;
      if (request.url().endsWith("/v1/replies")) replies += 1;
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(
      page.getByText("Не удалось разобрать запись. Запишите реплику заново."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Записать заново" }),
    ).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);
    expect(posts).toBe(1);
    expect(replies).toBe(0);
  } finally {
    delete process.env.BUDDY_E2E_EMPTY_TRANSCRIPT;
    await closeBuddy(app, "SD-008");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-009][SD-011] suggests a starter question and shows another one on request", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();

    await expect(
      page.getByText("Чтобы начать, скажите что-нибудь по-английски."),
    ).toBeVisible();
    const starter = page.locator(".starter-topic");
    const question = starter.locator('p[lang="en"]');
    await expect(starter).toBeVisible();
    const first = (await question.innerText()).trim();
    expect(first).not.toBe("");
    expect(first).toMatch(/^[\x20-\x7e]+$/);
    expect(first).toContain("?");
    await expect(page.getByRole("button", { name: "Записать" })).toBeEnabled();

    await page.getByRole("button", { name: "Другая тема" }).click();
    await expect
      .poll(async () => (await question.innerText()).trim())
      .not.toBe(first);
    const second = (await question.innerText()).trim();
    expect(second).toMatch(/^[\x20-\x7e]+$/);
    expect(second).toContain("?");
    await expect(page.locator(".message")).toHaveCount(0);

    await page.getByRole("button", { name: "Другая тема" }).click();
    await expect
      .poll(async () => (await question.innerText()).trim())
      .not.toBe(second);
    await expect(page.locator(".message")).toHaveCount(0);
  } finally {
    await closeBuddy(app, "SD-009-SD-011");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-010] starts from own topic while a starter question is shown", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const starter = page.locator(".starter-topic");
    await expect(starter).toBeVisible();
    const questionText = (
      await starter.locator('p[lang="en"]').innerText()
    ).trim();

    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(starter).toBeVisible();
    const responsePromise = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
    );
    await page.keyboard.up("Space");
    const response = await responsePromise;

    const sentHistory = await response.headerValue("x-e2e-history");
    expect(sentHistory).not.toBeNull();
    expect(JSON.parse(sentHistory ?? "null") ?? []).toEqual([]);
    const postData = await response.request().postData();
    expect(postData ?? "").not.toContain(questionText);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await expect(starter).toHaveCount(0);
    const messagesText = await page.locator(".message").allInnerTexts();
    expect(messagesText.join("\n")).not.toContain(questionText);
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText).not.toContain(questionText);
  } finally {
    await closeBuddy(app, "SD-010");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

async function sendFirstVoiceTurn(page: Page): Promise<void> {
  await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
  const response = page.waitForResponse(
    (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
  );
  await page.keyboard.down("Space");
  await expect(
    page.getByRole("button", { name: "Остановить и отправить" }),
  ).toBeVisible();
  await page.keyboard.up("Space");
  await response;
  await expect(page.getByText("I like to practice English")).toBeVisible();
  await expect(page.getByText("That sounds great!")).toBeVisible();
}

test("[SD-012][SD-013] copies only the text of the chosen message", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await sendFirstVoiceTurn(page);

    const readClipboard = () =>
      app!.evaluate(({ clipboard }) => clipboard.readText());

    const copyRequests: string[] = [];
    page.on("request", (request) =>
      copyRequests.push(`${request.method()} ${request.url()}`),
    );
    const feedTexts = () => page.locator(".message p").allInnerTexts();
    const before = await feedTexts();

    const userCopy = page.locator(".message.user").getByRole("button");
    await userCopy.click();
    await expect(userCopy).toHaveText("Скопировано");
    expect(await readClipboard()).toBe("I like to practice English");

    const buddyCopy = page.locator(".message.buddy").getByRole("button");
    await buddyCopy.click();
    await expect(buddyCopy).toHaveText("Скопировано");
    expect(await readClipboard()).toBe("That sounds great!");

    await expect(userCopy).toHaveText("Копировать");
    expect(copyRequests).toEqual([]);
    expect(await feedTexts()).toEqual(before);
  } finally {
    await closeBuddy(app, "SD-012-SD-013");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-014] confirms copy and returns the label without touching the clipboard", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await sendFirstVoiceTurn(page);

    const readClipboard = () =>
      app!.evaluate(({ clipboard }) => clipboard.readText());
    const button = page.locator(".message.user").getByRole("button");
    const feedTexts = () => page.locator(".message p").allInnerTexts();
    const before = await feedTexts();

    await button.click();
    await expect(button).toHaveText("Скопировано");
    expect(await readClipboard()).toBe("I like to practice English");
    expect(await feedTexts()).toEqual(before);

    // A second copy restarts the two-second confirmation label.
    await page.waitForTimeout(1200);
    await button.click();
    await page.waitForTimeout(1200);
    await expect(button).toHaveText("Скопировано");

    await expect(button).toHaveText("Копировать", { timeout: 4000 });
    expect(await readClipboard()).toBe("I like to practice English");
    expect(await feedTexts()).toEqual(before);

    await button.click();
    await expect(button).toHaveText("Скопировано");
    expect(await readClipboard()).toBe("I like to practice English");

    // Copying must not alter the dialogue history sent with the next turn.
    const responsePromise = page.waitForResponse(
      (value) => value.url().endsWith("/v1/replies") && value.status() === 200,
    );
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
    const response = await responsePromise;
    expect(await response.headerValue("x-e2e-history")).toBe(
      JSON.stringify([
        { role: "user", text: "I like to practice English" },
        { role: "buddy", text: "That sounds great!" },
      ]),
    );
  } finally {
    await closeBuddy(app, "SD-014");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-015] reports clipboard permission denial without changing clipboard or feed", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await sendFirstVoiceTurn(page);

    await app.evaluate(({ clipboard }) => {
      clipboard.writeText("previous clipboard text");
    });
    await page.evaluate(() => {
      const state = window as unknown as { clipboardWriteAttempts: number };
      state.clipboardWriteAttempts = 0;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () => {
            state.clipboardWriteAttempts += 1;
            return Promise.reject(
              new DOMException("denied", "NotAllowedError"),
            );
          },
        },
      });
    });

    const feedTexts = () => page.locator(".message p").allInnerTexts();
    const before = await feedTexts();
    const button = page.locator(".message.user").getByRole("button");
    await button.click();

    await expect(
      page.getByText("Не удалось скопировать реплику. Попробуйте ещё раз."),
    ).toBeVisible();
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(
      "previous clipboard text",
    );
    await expect(button).toBeEnabled();
    await expect(button).toHaveText("Копировать");
    expect(await feedTexts()).toEqual(before);

    // The button stays usable for a retry attempt.
    await button.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { clipboardWriteAttempts: number })
              .clipboardWriteAttempts,
        ),
      )
      .toBe(2);
    await expect(
      page.getByText("Не удалось скопировать реплику. Попробуйте ещё раз."),
    ).toBeVisible();
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(
      "previous clipboard text",
    );
    expect(await feedTexts()).toEqual(before);
  } finally {
    await closeBuddy(app, "SD-015");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("copy stays available while recording and waiting for a reply", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await sendFirstVoiceTurn(page);

    const readClipboard = () =>
      app!.evaluate(({ clipboard }) => clipboard.readText());
    const turns: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) turns.push(request.method());
    });
    await page.evaluate(() => {
      const state = window as unknown as { turnFetchCount: number };
      state.turnFetchCount = 0;
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (String(input).includes("/v1/replies")) {
          state.turnFetchCount += 1;
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 1500));
        }
        return originalFetch(input, init);
      };
    });
    const turnFetchCount = () =>
      page.evaluate(
        () => (window as unknown as { turnFetchCount: number }).turnFetchCount,
      );

    const userCopy = page.locator(".message.user").first().getByRole("button");
    const buddyCopy = page
      .locator(".message.buddy")
      .first()
      .getByRole("button");
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(userCopy).toBeEnabled();
    await userCopy.click();
    await expect(userCopy).toHaveText("Скопировано");
    expect(await readClipboard()).toBe("I like to practice English");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    expect(turns).toEqual([]);

    await page.keyboard.up("Space");
    await expect(page.getByText("Buddy готовит ответ")).toBeVisible();
    await expect(buddyCopy).toBeEnabled();
    await buddyCopy.click();
    await expect(buddyCopy).toHaveText("Скопировано");
    await expect(userCopy).toHaveText("Копировать");
    expect(await readClipboard()).toBe("That sounds great!");
    expect(await turnFetchCount()).toBe(1);

    await expect(
      page.getByText("I remember your English practice."),
    ).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(4);
    expect(await turnFetchCount()).toBe(1);
    expect(turns).toEqual(["POST"]);
    expect(await readClipboard()).toBe("That sounds great!");
  } finally {
    await closeBuddy(app, "copy-during-recording-waiting");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("denial and early keyup leave recording inactive", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "mediaDevices", {
        value: {
          getUserMedia: async () => {
            throw new DOMException("denied", "NotAllowedError");
          },
        },
      });
    });
    await page.reload();
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(page.getByText(/Разрешите Buddy доступ/)).toBeVisible();
    await page.keyboard.down("Space");
    await page.keyboard.up("Space");
    await expect(page.getByRole("button", { name: "Записать" })).toBeVisible();
  } finally {
    if (app) await app.close();
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

const groqNotice =
  "Во время записи аудио и текст диалога передаются в Groq для распознавания и подготовки ответа.";

test("[SD-016] shows a draft during space and button recording", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let replies = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) replies += 1;
    });
    await expect(page.getByText(groqNotice)).toBeVisible();

    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft")).toBeVisible({ timeout: 6000 });
    await expect(page.locator(".draft")).toContainText("I like to");
    expect(replies).toBe(0);
    expect(await page.locator(".message").count()).toBe(0);
    await expect(page.getByText(groqNotice)).toBeVisible();
    await page.keyboard.up("Space");
    await expect(page.getByText("That sounds great!")).toBeVisible();
    expect(replies).toBe(1);

    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft")).toBeVisible({ timeout: 6000 });
    await expect(page.getByText(groqNotice)).toBeVisible();
    expect(replies).toBe(1);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.locator(".message.buddy")).toHaveCount(2, {
      timeout: 6000,
    });
  } finally {
    await closeBuddy(app, "SD-016");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-017] updates one draft and skips requests during pause", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      (window as unknown as { __buddySpeechLevel: number }).__buddySpeechLevel =
        0.3;
      class MockAnalyser {
        fftSize = 1024;
        getFloatTimeDomainData(array: Float32Array) {
          const level =
            (window as unknown as { __buddySpeechLevel: number })
              .__buddySpeechLevel ?? 0;
          for (let i = 0; i < array.length; i += 1) array[i] = level;
        }
      }
      class MockAudioContext {
        state = "running";
        createMediaStreamSource() {
          return { connect() {}, disconnect() {} };
        }
        createAnalyser() {
          return new MockAnalyser();
        }
        resume() {
          return Promise.resolve();
        }
        close() {
          return Promise.resolve();
        }
      }
      (
        window as unknown as { AudioContext: typeof MockAudioContext }
      ).AudioContext = MockAudioContext;
    });
    await page.reload();
    let transcribeRequests = 0;
    let replies = 0;
    page.on("request", (request) => {
      if (request.url().includes("/v1/transcribe")) transcribeRequests += 1;
      if (request.url().endsWith("/v1/replies")) replies += 1;
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft")).toContainText("I like to", {
      timeout: 6000,
    });
    const beforePause = transcribeRequests;
    await page.evaluate(() => {
      (window as unknown as { __buddySpeechLevel: number }).__buddySpeechLevel =
        0;
    });
    await page.waitForTimeout(2500);
    expect(transcribeRequests).toBe(beforePause);
    expect(replies).toBe(0);
    await expect(page.locator(".draft")).toContainText("I like to");
    await expect(page.locator(".message")).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as { __buddySpeechLevel: number }).__buddySpeechLevel =
        0.3;
    });
    await expect(page.locator(".draft")).toContainText(
      "I like to practice English",
      { timeout: 6000 },
    );
    await expect(page.locator(".draft")).toHaveCount(1);
    await expect(page.locator(".message")).toHaveCount(0);
    expect(replies).toBe(0);
  } finally {
    await closeBuddy(app, "SD-017");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-018] shows transcribing and generating statuses and final transcript", async () => {
  process.env.BUDDY_E2E_FINAL_TRANSCRIBE_DELAY_MS = "1000";
  process.env.BUDDY_E2E_REPLY_DELAY_MS = "1000";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft")).toBeVisible({ timeout: 6000 });
    await page.keyboard.up("Space");
    await expect(page.getByText("Распознаю речь…")).toBeVisible();
    await expect(page.locator(".draft")).toBeVisible();
    await expect(
      page.locator(".message.user").getByText("I like to practice English"),
    ).toBeVisible({ timeout: 6000 });
    await expect(page.getByText("Buddy готовит ответ")).toBeVisible();
    await expect(page.locator(".message.buddy")).toHaveCount(1, {
      timeout: 6000,
    });
    await expect(page.locator(".draft")).toHaveCount(0);
    await expect(
      page.locator(".message.buddy").getByText("That sounds great!"),
    ).toHaveCount(1);
    const conversationText = await page.locator(".conversation").innerText();
    expect(conversationText.indexOf("I like to practice English")).toBeLessThan(
      conversationText.indexOf("That sounds great!"),
    );
  } finally {
    delete process.env.BUDDY_E2E_FINAL_TRANSCRIBE_DELAY_MS;
    delete process.env.BUDDY_E2E_REPLY_DELAY_MS;
    await closeBuddy(app, "SD-018");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-019] cancels recording and drops the draft on blur", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let replies = 0;
    let finalTranscribes = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) replies += 1;
      if (request.url().endsWith("/v1/transcribe")) finalTranscribes += 1;
    });
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft")).toBeVisible({ timeout: 6000 });
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(page.locator(".draft")).toHaveCount(0);
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(
      page.getByText("Запись отменена: окно Buddy больше не активно."),
    ).toBeVisible();
    await page.waitForTimeout(300);
    expect(replies).toBe(0);
    expect(finalTranscribes).toBe(0);
  } finally {
    await closeBuddy(app, "SD-019");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-020] keeps transcript when reply fails and retries only the reply", async () => {
  process.env.BUDDY_E2E_REPLY_FAIL_ONCE = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let replies = 0;
    let finalTranscribes = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) replies += 1;
      if (request.url().endsWith("/v1/transcribe")) finalTranscribes += 1;
    });
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.locator(".message.user")).toHaveCount(1, {
      timeout: 6000,
    });
    await expect(
      page.locator(".message.user").getByText("I like to practice English"),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Повторить" })).toBeVisible();
    await expect(
      page.getByText("Не удалось получить ответ Buddy. Попробуйте ещё раз."),
    ).toBeVisible();
    await expect(page.locator(".message.buddy")).toHaveCount(0);
    expect(replies).toBe(1);
    expect(finalTranscribes).toBe(1);

    await page.getByRole("button", { name: "Повторить" }).click();
    await expect(page.locator(".message.buddy")).toHaveCount(1, {
      timeout: 6000,
    });
    await expect(
      page.locator(".message.buddy").getByText("That sounds great!"),
    ).toHaveCount(1);
    await expect(page.locator(".message.user")).toHaveCount(1);
    expect(replies).toBe(2);
    expect(finalTranscribes).toBe(1);
  } finally {
    delete process.env.BUDDY_E2E_REPLY_FAIL_ONCE;
    await closeBuddy(app, "SD-020");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-021] removes draft and asks to record again for empty final transcript", async () => {
  process.env.BUDDY_E2E_EMPTY_TRANSCRIPT = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let replies = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) replies += 1;
    });
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(page.locator(".draft")).toBeVisible({ timeout: 6000 });
    await page.keyboard.up("Space");
    await expect(page.locator(".draft")).toHaveCount(0);
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(
      page.getByText("Не удалось разобрать запись. Запишите реплику заново."),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Записать заново" }),
    ).toBeVisible();
    expect(replies).toBe(0);
  } finally {
    delete process.env.BUDDY_E2E_EMPTY_TRANSCRIPT;
    await closeBuddy(app, "SD-021");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-022] keeps the last draft when an intermediate request fails", async () => {
  process.env.BUDDY_E2E_DRAFT_FAIL_ONCE = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    const draftStatuses: number[] = [];
    page.on("response", (response) => {
      if (response.url().includes("/v1/transcribe?mode=draft")) {
        draftStatuses.push(response.status());
      }
    });
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(page.locator(".draft")).toContainText("I like to", {
      timeout: 6000,
    });
    await expect
      .poll(() => draftStatuses.some((status) => status >= 500))
      .toBe(true);
    await expect(page.locator(".draft")).toContainText("I like to");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(page.getByText(/Не удалось отправить запись/)).toHaveCount(0);

    await expect(page.locator(".draft")).toContainText(
      "I like to practice English",
      { timeout: 6000 },
    );
    await expect(page.locator(".draft")).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
  } finally {
    delete process.env.BUDDY_E2E_DRAFT_FAIL_ONCE;
    await closeBuddy(app, "SD-022");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("shows a draft with the timer fallback when AudioContext is unavailable", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      Object.defineProperty(window, "AudioContext", {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(window, "webkitAudioContext", {
        configurable: true,
        value: undefined,
      });
    });
    await page.reload();
    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft")).toContainText("I like to", {
      timeout: 6000,
    });
    await expect(page.locator(".message")).toHaveCount(0);
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await expect(page.locator(".message.buddy")).toHaveCount(1, {
      timeout: 6000,
    });
    await expect(page.locator(".draft")).toHaveCount(0);
  } finally {
    await closeBuddy(app, "audio-context-fallback");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("blur after stop while MediaRecorder is still flushing cancels the turn", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    await page.addInitScript(() => {
      const Original = window.MediaRecorder;
      class DelayedStopRecorder extends Original {
        stop() {
          if (this.state !== "recording") return;
          const originalStop = super.stop.bind(this);
          setTimeout(() => originalStop(), 250);
        }
      }
      (
        window as unknown as { MediaRecorder: typeof MediaRecorder }
      ).MediaRecorder = DelayedStopRecorder;
    });
    await page.reload();
    let finalTranscribes = 0;
    let replies = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/transcribe")) finalTranscribes += 1;
      if (request.url().endsWith("/v1/replies")) replies += 1;
    });
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft")).toBeVisible({ timeout: 6000 });
    await page.keyboard.up("Space");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(
      page.getByText("Запись отменена: окно Buddy больше не активно."),
    ).toBeVisible();
    await expect(page.locator(".draft")).toHaveCount(0);
    await page.waitForTimeout(800);
    await expect(page.locator(".message")).toHaveCount(0);
    expect(finalTranscribes).toBe(0);
    expect(replies).toBe(0);
  } finally {
    await closeBuddy(app, "blur-during-flush");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-023] ignores a delayed draft after cancel and updates a newer draft", async () => {
  process.env.BUDDY_E2E_DRAFT_DELAY_MS = "3000";
  process.env.BUDDY_E2E_DRAFT_STALE = "1";
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let replies = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) replies += 1;
    });
    const firstDraftRequest = page.waitForRequest((request) =>
      request.url().includes("/v1/transcribe?mode=draft"),
    );
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await firstDraftRequest;
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(page.locator(".draft")).toHaveCount(0);
    await expect(page.locator(".message")).toHaveCount(0);

    await page.getByRole("button", { name: "Записать" }).click();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await expect(page.locator(".draft")).toContainText(
      "I like to practice English",
      { timeout: 6000 },
    );
    await page.waitForTimeout(2500);
    await expect(page.locator(".draft")).toContainText(
      "I like to practice English",
    );
    await expect(page.locator(".draft")).not.toContainText("stale draft");
    await expect(page.locator(".draft")).toHaveCount(1);
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    expect(replies).toBe(0);
  } finally {
    delete process.env.BUDDY_E2E_DRAFT_DELAY_MS;
    delete process.env.BUDDY_E2E_DRAFT_STALE;
    await closeBuddy(app, "SD-023");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-024] switching to complex keeps feed and history and does not start recording or requests", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let replies = 0;
    let transcribes = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) replies += 1;
      if (request.url().includes("/v1/transcribe")) transcribes += 1;
    });

    const firstReply = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/replies") && response.status() === 200,
    );
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await firstReply;
    await expect(page.locator(".message.user")).toHaveCount(1);
    await expect(page.locator(".message.buddy")).toHaveCount(1);

    const simpleButton = page.getByRole("button", { name: "Простая речь" });
    const complexButton = page.getByRole("button", { name: "Сложная речь" });
    await expect(simpleButton).toHaveAttribute("aria-pressed", "true");
    await expect(complexButton).toHaveAttribute("aria-pressed", "false");

    const repliesBefore = replies;
    const transcribesBefore = transcribes;
    await complexButton.click();

    await expect(complexButton).toHaveAttribute("aria-pressed", "true");
    await expect(simpleButton).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".message.user")).toHaveCount(1);
    await expect(page.locator(".message.buddy")).toHaveCount(1);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toHaveCount(0);
    expect(replies).toBe(repliesBefore);
    expect(transcribes).toBe(transcribesBefore);

    await page.keyboard.down("Space");
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toBeVisible();
    await page.keyboard.up("Space");
  } finally {
    await closeBuddy(app, "SD-024");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

test("[SD-030] switching from complex to simple keeps feed and history and does not start recording or requests", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch);
    app = await launchBuddy(join(scratch, "electron-profile"));
    const page = await app.firstWindow();
    let replies = 0;
    let transcribes = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/v1/replies")) replies += 1;
      if (request.url().includes("/v1/transcribe")) transcribes += 1;
    });

    const firstReply = page.waitForResponse(
      (response) =>
        response.url().endsWith("/v1/replies") && response.status() === 200,
    );
    await page.getByRole("button", { name: "Записать" }).click();
    await page.getByRole("button", { name: "Остановить и отправить" }).click();
    await firstReply;
    await expect(page.locator(".message.buddy")).toHaveCount(1);

    const simpleButton = page.getByRole("button", { name: "Простая речь" });
    const complexButton = page.getByRole("button", { name: "Сложная речь" });
    await complexButton.click();
    await expect(complexButton).toHaveAttribute("aria-pressed", "true");

    const repliesBefore = replies;
    const transcribesBefore = transcribes;
    await simpleButton.click();

    await expect(simpleButton).toHaveAttribute("aria-pressed", "true");
    await expect(complexButton).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".message.user")).toHaveCount(1);
    await expect(page.locator(".message.buddy")).toHaveCount(1);
    await expect(page.getByText("I like to practice English")).toBeVisible();
    await expect(page.getByText("That sounds great!")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Остановить и отправить" }),
    ).toHaveCount(0);
    expect(replies).toBe(repliesBefore);
    expect(transcribes).toBe(transcribesBefore);
  } finally {
    await closeBuddy(app, "SD-030");
    await stopProcess(server);
    await rm(scratch, { recursive: true, force: true });
  }
});

async function withBuddy(
  id: string,
  run: (page: Page, app: ElectronApplication, scratch: string) => Promise<void>,
  env: Record<string, string> = {},
) {
  const scratch = await mkdtemp(join(tmpdir(), "buddy-e2e-"));
  let server: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  try {
    server = await startGo(scratch, env);
    app = await launchBuddy(join(scratch, "profile"));
    // The restart scenario closes its first window before launching another instance.
    app.once("close", () => { app = undefined; });
    const page = await app.firstWindow();
    await expect(page.locator(".starter-topic")).toBeVisible();
    await run(page, app, scratch);
  } finally {
    try {
      await closeBuddy(app, id);
    } finally {
      await stopProcess(server);
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
async function voiceTurn(page: Page) {
  await button(page, "Записать").click();
  const reply = page.waitForResponse((r) => r.url().endsWith("/v1/replies"));
  await button(page, "Остановить и отправить").click();
  return await reply;
}

test("[SD-025] default difficulty, new conversation and restart", async () => {
  await withBuddy("SD-025", async (page, app, scratch) => {
    await expect(button(page, "Простая речь")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await button(page, "Сложная речь").click();
    expect((await voiceTurn(page)).request().postDataJSON().difficulty).toBe(
      "complex",
    );
    await button(page, "Новый разговор").click();
    await expect(page.locator(".message")).toHaveCount(0);
    await expect(button(page, "Сложная речь")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await closeBuddy(app, "SD-025");
    const restarted = await launchBuddy(join(scratch, "profile"));
    try {
      await expect(
        button(await restarted.firstWindow(), "Простая речь"),
      ).toHaveAttribute("aria-pressed", "true");
    } finally {
      await closeBuddy(restarted, "SD-025-restart");
    }
  });
});

test("[SD-026] difficulty is locked while recording, transcribing and generating", async () => {
  await withBuddy(
    "SD-026",
    async (page) => {
      const complex = button(page, "Сложная речь");
      await button(page, "Записать").click();
      await expect(complex).toBeDisabled();
      await button(page, "Остановить и отправить").click();
      for (const text of ["Распознаю речь…", "Buddy готовит ответ"]) {
        await expect(page.getByText(text, { exact: true })).toBeVisible();
        await expect(complex).toBeDisabled();
        await expect(button(page, "Простая речь")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
      }
      await expect(complex).toBeEnabled();
    },
    {
      BUDDY_E2E_FINAL_TRANSCRIBE_DELAY_MS: "750",
      BUDDY_E2E_REPLY_DELAY_MS: "750",
    },
  );
});

test("[SD-027] next request retains previous turns and uses complex speech", async () => {
  await withBuddy("SD-027", async (page) => {
    await voiceTurn(page);
    const texts = page.locator(".message p");
    await expect(texts).toHaveCount(2);
    const before = await texts.allTextContents();
    await button(page, "Сложная речь").click();
    const req = (await voiceTurn(page)).request().postDataJSON();
    expect(req.difficulty).toBe("complex");
    expect(req.history).toEqual([
      { role: "user", text: before[0] },
      { role: "buddy", text: before[1] },
    ]);
    await expect(texts).toHaveCount(4);
    expect((await texts.allTextContents()).slice(0, 2)).toEqual(before);
    await expect(texts.last()).toContainText("wonderful");
  });
});

test("[SD-028] the same input gets different difficulty-specific replies", async ({
  request,
}) => {
  await withBuddy("SD-028", async () => {
    const ask = async (difficulty: string) => {
      const result = await request.post(origin + "/v1/replies", {
        data: {
          transcript: "I like to practice English",
          history: [],
          difficulty,
        },
      });
      expect(result.ok()).toBe(true);
      return (await result.json()).reply;
    };
    expect(await ask("simple")).toBe("That sounds great!");
    expect(await ask("complex")).toContain("enjoyable");
  });
});

test("[SD-029] retry keeps transcript and history, applies current difficulty once", async () => {
  await withBuddy(
    "SD-029",
    async (page) => {
      const first = await voiceTurn(page);
      expect(first.ok()).toBe(false);
      await button(page, "Сложная речь").click();
      const next = page.waitForRequest((r) => r.url().endsWith("/v1/replies"));
      await button(page, "Повторить").click();
      expect((await next).postDataJSON()).toEqual({
        ...first.request().postDataJSON(),
        difficulty: "complex",
      });
      await expect(page.locator(".message.buddy")).toHaveCount(1);
      await expect(page.locator(".message.user")).toHaveCount(1);
      await expect(page.locator(".message.buddy")).toContainText("wonderful");
    },
    { BUDDY_E2E_REPLY_FAIL_ONCE: "1" },
  );
});

async function verifyExport(
  page: Page,
  app: ElectronApplication,
  scratch: string,
  expected: string,
) {
  const target = join(scratch, "buddy.md");
  await app.evaluate(({ session }, path) => {
    session.defaultSession.once("will-download", (_event, item) => {
      if (item.getFilename() === "buddy.md") item.setSavePath(path);
      else item.cancel();
    });
  }, target);
  await button(page, "Скачать .md").click();
  await expect
    .poll(() => readFile(target, "utf8").catch(() => ""))
    .toBe(expected);
}
const firstPair =
  "## Вы\n\nI like to practice English\n\n## Buddy\n\nThat sounds great!\n";

test("[SD-031] downloads the current conversation in order", async () => {
  await withBuddy("SD-031", async (page, app, scratch) => {
    await voiceTurn(page);
    await voiceTurn(page);
    await expect(page.locator(".message")).toHaveCount(4);
    await verifyExport(
      page,
      app,
      scratch,
      firstPair +
        "\n## Вы\n\nI like to practice English\n\n## Buddy\n\nI remember your English practice.\n",
    );
    await expect(page.locator(".message")).toHaveCount(4);
  });
});

test("[SD-032] excludes starter and previous conversation from export", async () => {
  await withBuddy("SD-032", async (page, app, scratch) => {
    await button(page, "Сложная речь").click();
    await voiceTurn(page);
    await button(page, "Новый разговор").click();
    await expect(button(page, "Скачать .md")).toBeDisabled();
    await button(page, "Простая речь").click();
    await voiceTurn(page);
    await expect(page.locator(".message")).toHaveCount(2);
    await verifyExport(page, app, scratch, firstPair);
  });
});
// Two deterministic audio inputs make volume, pause and device selection testable on CI.
async function installInputs(page: Page) {
  await page.evaluate(() => {
    const devices = [
      {
        deviceId: "internal",
        label: "Встроенный микрофон",
        kind: "audioinput",
      },
      { deviceId: "headset", label: "Гарнитура", kind: "audioinput" },
    ];
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    oscillator.start();
    Object.defineProperty(navigator.mediaDevices, "enumerateDevices", {
      value: async () => devices,
    });
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: async (c: MediaStreamConstraints) => {
        await context.resume();
        const id =
          (
            (c.audio as MediaTrackConstraints)
              .deviceId as ConstrainDOMStringParameters
          )?.exact ?? "internal";
        const gain = context.createGain();
        gain.gain.value = id === "headset" ? 0.35 : 0.01;
        const dest = context.createMediaStreamDestination();
        oscillator.connect(gain).connect(dest);
        Object.assign(window, {
          devices,
          gain,
          sourceId: id,
          track: dest.stream.getAudioTracks()[0],
        });
        return dest.stream;
      },
    });
  });
}
type AudioFixture = Window & {
  devices: MediaDeviceInfo[];
  track: MediaStreamTrack;
  gain: GainNode;
  sourceId: string;
  oldTrack: MediaStreamTrack;
};
const level = (page: Page) =>
  page.locator("meter").evaluate((el: HTMLMeterElement) => el.value);
const setGain = (page: Page, value: number) =>
  page.evaluate((n) => {
    (window as unknown as AudioFixture).gain.gain.value = n;
  }, value);
test("[SD-033] the same tone at higher amplitude registers higher on both recording paths", async () => {
  await withBuddy("SD-033", async (page) => {
    await installInputs(page);
    await button(page, "Записать").click();
    await expect.poll(() => level(page)).toBeGreaterThan(0.06);
    const quiet = await level(page);
    await button(page, "Остановить и отправить").click();
    await expect(page.locator(".message.buddy")).toHaveCount(1);
    await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
    await page.keyboard.down("Space");
    await expect(button(page, "Остановить и отправить")).toBeVisible();
    await setGain(page, 0.35);
    await expect.poll(() => level(page)).toBeGreaterThan(quiet * 3);
    await page.keyboard.up("Space");
    await expect(page.locator(".message.buddy")).toHaveCount(2);
  });
});

test("[SD-034] silence and a disabled track show zero without stopping", async () => {
  await withBuddy("SD-034", async (page) => {
    await installInputs(page);
    await button(page, "Записать").click();
    await expect.poll(() => level(page)).toBeGreaterThan(0);
    await setGain(page, 0);
    await expect.poll(() => level(page)).toBe(0);
    await setGain(page, 0.3);
    await expect.poll(() => level(page)).toBeGreaterThan(0.4);
    await page.evaluate(() => {
      (window as unknown as AudioFixture).track.enabled = false;
    });
    await expect.poll(() => level(page)).toBe(0);
    await expect(button(page, "Остановить и отправить")).toBeEnabled();
    await expect(page.locator(".message")).toHaveCount(0);
  });
});

test("[SD-035] stop and cancel release the meter", async () => {
  await withBuddy("SD-035", async (page) => {
    await installInputs(page);
    for (const cancel of [true, false]) {
      await button(page, "Записать").click();
      await expect.poll(() => level(page)).toBeGreaterThan(0);
      if (cancel)
        await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      else await button(page, "Остановить и отправить").click();
      await expect(button(page, "Записать")).toBeEnabled();
      expect(await level(page)).toBe(0);
      expect(
        await page.evaluate(
          () => (window as unknown as AudioFixture).track.readyState,
        ),
      ).toBe("ended");
    }
  });
});
async function inputs(page: Page) {
  await installInputs(page);
  await page.evaluate(() =>
    navigator.mediaDevices.dispatchEvent(new Event("devicechange")),
  );
  const list = page.getByRole("combobox", { name: "Микрофон" });
  await expect(list.locator("option")).toHaveText([
    "Системный микрофон",
    "Встроенный микрофон",
    "Гарнитура",
  ]);
  return list;
}
async function rememberTrack(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as AudioFixture;
    w.oldTrack = w.track;
  });
}
async function assertHeadset(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const w = window as unknown as AudioFixture;
        return [w.sourceId, w.oldTrack.readyState, w.track.readyState];
      }),
    )
    .toEqual(["headset", "ended", "live"]);
}
test("[SD-036] lists inputs and reflects the selected microphone", async () => {
  await withBuddy("SD-036", async (page) => {
    const list = await inputs(page);
    await list.selectOption("headset");
    await expect(list).toHaveValue("headset");
  });
});
test("[SD-037] preview changes sources without recording or sending audio", async () => {
  await withBuddy("SD-037", async (page) => {
    const list = await inputs(page);
    let requests = 0;
    page.on("request", (r) => {
      if (r.url().includes("/v1/")) requests++;
    });
    await list.selectOption("internal");
    await button(page, "Проверить микрофон").click();
    await expect.poll(() => level(page)).toBeGreaterThan(0.06);
    const quiet = await level(page);
    await rememberTrack(page);
    await list.selectOption("headset");
    await assertHeadset(page);
    await expect.poll(() => level(page)).toBeGreaterThan(quiet * 3);
    await button(page, "Завершить проверку").click();
    await expect.poll(() => level(page)).toBe(0);
    await expect(page.locator(".message,.draft")).toHaveCount(0);
    expect(requests).toBe(0);
  });
});
test("[SD-038] next recording uses the selected input and stops preview", async () => {
  await withBuddy("SD-038", async (page) => {
    const list = await inputs(page);
    await list.selectOption("headset");
    await button(page, "Проверить микрофон").click();
    await expect.poll(() => level(page)).toBeGreaterThan(0.4);
    await rememberTrack(page);
    await button(page, "Записать").click();
    await assertHeadset(page);
    await expect(list).toBeDisabled();
    await expect.poll(() => level(page)).toBeGreaterThan(0.4);
    await button(page, "Остановить и отправить").click();
    await expect(page.locator(".message.buddy")).toHaveCount(1);
    await expect(list).toBeEnabled();
  });
});
test("[SD-039] unplugging a previewed mic releases the stream", async () => {
  await withBuddy("SD-039", async (page) => {
    const list = await inputs(page);
    await list.selectOption("headset");
    await button(page, "Проверить микрофон").click();
    await expect.poll(() => level(page)).toBeGreaterThan(0.4);
    await page.evaluate(() => {
      (window as unknown as AudioFixture).devices.pop();
      navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
    });
    await expect(list).toHaveValue("");
    await expect(page.getByText(/Микрофон отключён/)).toBeVisible();
    expect(await level(page)).toBe(0);
    expect(
      await page.evaluate(
        () => (window as unknown as AudioFixture).track.readyState,
      ),
    ).toBe("ended");
  });
});

test("[SD-040] two partner cards and a signed reply with the selected avatar", async () => {
  await withBuddy("SD-040", async (page) => {
    const cards = page.locator(".partners button");
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText("Преподаватель");
    await expect(cards.last()).toContainText("Бариста");
    await expect(cards.first().locator("img")).toHaveAttribute(
      "src",
      "/brand/bear.webp",
    );
    const mia = cards.last();
    await expect(mia.locator("img")).toHaveAttribute("src", "/brand/mia.svg");
    await mia.click();
    await expect(mia).toHaveAttribute("aria-pressed", "true");
    const reply = await voiceTurn(page);
    expect(reply.request().postDataJSON().partner).toBe("mia");
    const label = page.locator(".message.buddy .label");
    await expect(label).toHaveText("Mia");
    await expect(label.locator("img")).toHaveAttribute("src", "/brand/mia.svg");
    await expect(page.locator(".message.buddy p")).toContainText(
      "What size coffee",
    );
  });
});

test("[SD-041] switching partners preserves authors in chat and Markdown", async () => {
  await withBuddy("SD-041", async (page, app, scratch) => {
    await voiceTurn(page);
    await page.getByRole("button", { name: /Mia/ }).click();
    const req = (await voiceTurn(page)).request().postDataJSON();
    expect(req.history).toEqual([
      { role: "user", text: "I like to practice English" },
      { role: "buddy", text: "That sounds great!" },
    ]);
    await expect(page.locator(".message.buddy .label")).toHaveText([
      "Buddy",
      "Mia",
    ]);
    await verifyExport(
      page,
      app,
      scratch,
      firstPair +
        "\n## Вы\n\nI like to practice English\n\n## Mia\n\nWelcome! What size coffee would you like?\n",
    );
  });
});

test("[SD-042] coffee practice differentiates the two partners", async ({
  request,
}) => {
  await withBuddy("SD-042", async () => {
    for (const partner of ["buddy", "mia"]) {
      const response = await request.post(origin + "/v1/replies", {
        data: {
          transcript: "Let's practise ordering coffee",
          history: [],
          partner,
          difficulty: "simple",
        },
      });
      expect(response.ok()).toBe(true);
      expect((await response.json()).reply).toContain(
        partner === "buddy" ? "Try saying" : "What size coffee",
      );
    }
  });
});

test("[SD-043] retry retains the barista and a single answer", async () => {
  await withBuddy(
    "SD-043",
    async (page) => {
      const mia = page.getByRole("button", { name: /Mia/ });
      await mia.click();
      expect((await voiceTurn(page)).ok()).toBe(false);
      await expect(mia).toBeDisabled();
      const next = page.waitForRequest((r) => r.url().endsWith("/v1/replies"));
      await button(page, "Повторить").click();
      expect((await next).postDataJSON().partner).toBe("mia");
      await expect(page.locator(".message.buddy .label")).toHaveText(["Mia"]);
      await expect(page.locator(".message.user")).toHaveCount(1);
      await expect(mia).toBeEnabled();
    },
    { BUDDY_E2E_REPLY_FAIL_ONCE: "1" },
  );
});

// A single, reproducible walkthrough for the pull request.
if (process.env.BUDDY_E2E_OVERVIEW === "1") {
  test("Buddy overview", async () => {
    test.setTimeout(120_000);
    await withBuddy(
      "overview",
      async (page, app, scratch) => {
        const show = async (label: string, ms = 1750) => {
          console.log(
            Math.round(await page.evaluate(() => performance.now())),
            label,
          );
          await page.waitForTimeout(ms);
        };
        const click = async (name: string) => button(page, name).click();
        const stop = async () => {
          await click("Остановить и отправить");
          await expect(button(page, "Записать")).toBeEnabled();
        };
        await show("start");
        await page.locator(".conversation").click({ position: { x: 4, y: 4 } });
        await page.keyboard.down("Space");
        await expect(button(page, "Остановить и отправить")).toBeVisible();
        await show("record", 700);
        await expect(page.locator(".draft p")).toHaveText("I like to");
        await show("draft", 900);
        await expect(page.locator(".draft p")).toHaveText(
          "I like to practice English",
        );
        await show("update", 1350);
        await page.keyboard.up("Space");
        await expect(page.locator(".message.buddy p")).toHaveText(
          "That sounds great!",
        );
        await show("reply");
        for (const [i, t] of [
          "I like to practice English",
          "That sounds great!",
        ].entries()) {
          await button(page, "Копировать").nth(i).click();
          await expect
            .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
            .toBe(t);
          await show("copy" + i, 1550);
        }
        await click("Сложная речь");
        await show("difficulty", 1200);
        await click("Записать");
        await page.waitForTimeout(750);
        await stop();
        await expect(page.locator(".message.buddy p").last()).toContainText(
          "wonderful",
        );
        await show("advanced", 2850);
        await click("Новый разговор");
        await click("Простая речь");
        const topic = page.locator(".starter-topic-question");
        const initial = await topic.innerText();
        await show("topic");
        await click("Другая тема");
        await expect(topic).not.toHaveText(initial);
        await show("next");
        const list = await inputs(page);
        await list.selectOption("internal");
        await click("Проверить микрофон");
        await show("internal");
        await list.selectOption("headset");
        await show("headset");
        await click("Записать");
        await setGain(page, 0.008);
        await show("quiet", 1650);
        await setGain(page, 0);
        await show("pause", 1500);
        await setGain(page, 0.38);
        await show("loud", 1900);
        await stop();
        await show("end");
        await click("Новый разговор");
        // The scripted speech service supplies the same final question for both roles.
        const phrase = "Let's practise ordering coffee";
        await page.route("**/v1/transcribe", (route) =>
          route.fulfill({ json: { transcript: phrase } }),
        );
        await click("Записать");
        await page.waitForTimeout(650);
        await stop();
        await expect(page.locator(".message.buddy p")).toContainText(
          "Try saying",
        );
        await show("teacher", 2500);
        await page.getByRole("button", { name: /Mia/ }).click();
        await show("partner");
        await click("Записать");
        await page.waitForTimeout(650);
        await stop();
        await expect(page.locator(".message.buddy p").last()).toContainText(
          "What size coffee",
        );
        await show("barista", 2450);
        const markdown =
          "## Вы\n\n" +
          phrase +
          "\n\n## Buddy\n\nTry saying ‘Could I have a latte, please?’\n\n## Вы\n\n" +
          phrase +
          "\n\n## Mia\n\nWelcome! What size coffee would you like?\n";
        await verifyExport(page, app, scratch, markdown);
        if (videoDir)
          await copyFile(join(scratch, "buddy.md"), join(videoDir, "buddy.md"));
        await show("download", 4200);
      },
      {
        BUDDY_E2E_FINAL_TRANSCRIBE_DELAY_MS: "400",
        BUDDY_E2E_REPLY_DELAY_MS: "1100",
      },
    );
  });
}
