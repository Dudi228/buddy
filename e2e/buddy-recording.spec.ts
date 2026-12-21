import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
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

async function startGo(scratch: string): Promise<ChildProcess> {
  if (!(await portIsFree()))
    throw new Error("127.0.0.1:8080 is already in use");
  const binary = join(scratch, "buddy-server");
  execFileSync("go", ["build", "-tags", "e2e", "-o", binary, "."], {
    cwd: join(root, "server"),
    stdio: "pipe",
  });
  const child = spawn(binary, ["-web", webDir], {
    cwd: root,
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
    await page.locator(".conversation").click();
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
      if (request.url().endsWith("/v1/replies")) requests.push(request.method());
    });

    await page.locator(".conversation").click();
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
      if (request.url().includes("/v1/transcribe") || request.url().endsWith("/v1/replies")) turns.push(request.method());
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
      if (response.url().endsWith("/v1/transcribe")) statuses.push(response.status());
    });
    const sendRecording = async () => {
      await page.locator(".conversation").click();
      await page.keyboard.down("Space");
      await expect(page.getByRole("button", { name: "Остановить и отправить" })).toBeVisible();
      await page.keyboard.up("Space");
    };
    const transcript = page.getByText("I like to practice English", { exact: true });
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
    await expect(page.getByText("I remember your English practice.", { exact: true })).toHaveCount(1);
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
    await expect.poll(async () => (await question.innerText()).trim()).not.toBe(
      first,
    );
    const second = (await question.innerText()).trim();
    expect(second).toMatch(/^[\x20-\x7e]+$/);
    expect(second).toContain("?");
    await expect(page.locator(".message")).toHaveCount(0);

    await page.getByRole("button", { name: "Другая тема" }).click();
    await expect.poll(async () => (await question.innerText()).trim()).not.toBe(
      second,
    );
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

    await page.locator(".conversation").click();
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
  await page.locator(".conversation").click();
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
    await page.locator(".conversation").click();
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
    expect(
      await app.evaluate(({ clipboard }) => clipboard.readText()),
    ).toBe("previous clipboard text");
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
    expect(
      await app.evaluate(({ clipboard }) => clipboard.readText()),
    ).toBe("previous clipboard text");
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
        () =>
          (window as unknown as { turnFetchCount: number }).turnFetchCount,
      );

    const userCopy = page
      .locator(".message.user")
      .first()
      .getByRole("button");
    const buddyCopy = page
      .locator(".message.buddy")
      .first()
      .getByRole("button");
    await page.locator(".conversation").click();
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

    await page.locator(".conversation").click();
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
      (window as unknown as { __buddySpeechLevel: number }).__buddySpeechLevel = 0.3;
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
      (window as unknown as { __buddySpeechLevel: number }).__buddySpeechLevel = 0;
    });
    await page.waitForTimeout(2500);
    expect(transcribeRequests).toBe(beforePause);
    expect(replies).toBe(0);
    await expect(page.locator(".draft")).toContainText("I like to");
    await expect(page.locator(".message")).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as { __buddySpeechLevel: number }).__buddySpeechLevel = 0.3;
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
    await page.locator(".conversation").click();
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
    await page.locator(".conversation").click();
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
    await expect(page.getByText("Не удалось получить ответ Buddy. Попробуйте ещё раз.")).toBeVisible();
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
    await page.locator(".conversation").click();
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
    await page.locator(".conversation").click();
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
    await page.locator(".conversation").click();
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
    await page.locator(".conversation").click();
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
