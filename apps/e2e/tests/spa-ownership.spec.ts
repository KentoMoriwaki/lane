import { instant } from "@next/playwright";
import { expect, test, type Page } from "@playwright/test";

const ACME_TASK = "Review billing webhook retry behavior";
const ACME_TEAM = "Acme Product Team";
const GROWTH_TEAM = "Growth Pod";
const GROWTH_TEAM_ID = "t_growth";
const GROWTH_TASK = "Welcome email rewrite";

const SPA_VARIANTS = [
  {
    path: "/lane-spa",
    shellTestId: "lane-spa-workspace-shell",
    shellLabel: "Loading Lane SPA workspace",
    // Nothing above the workspace waits for a read, so a navigation goes straight
    // to its own frame, with a skeleton per section.
    instantly: (page: Page) => page.getByRole("button", { name: "New task" }),
  },
  {
    path: "/react-query",
    shellTestId: "react-query-spa-workspace-shell",
    shellLabel: "Loading React Query SPA workspace",
    instantly: (page: Page) => page.getByLabel("Loading React Query SPA workspace"),
  },
] as const;

function taskRow(page: Page, title: string) {
  return page.getByRole("button", { name: new RegExp(title) });
}

function detailTitle(page: Page) {
  return page
    .locator("aside")
    .filter({ has: page.locator("textarea") })
    .locator("textarea")
    .first();
}

for (const variant of SPA_VARIANTS) {
  test(`${variant.path} keeps workspace data out of SSR and fetches it in the browser`, async ({
    page,
    request,
  }) => {
    const response = await request.get(variant.path);
    expect(response.ok()).toBe(true);
    const html = await response.text();

    expect(html).toContain(`data-testid="${variant.shellTestId}"`);
    expect(html).toContain(`aria-label="${variant.shellLabel}"`);
    expect(html).not.toContain(ACME_TASK);
    expect(html).not.toContain("Maya Chen");

    const browserApiGets: string[] = [];
    page.on("request", (browserRequest) => {
      const url = new URL(browserRequest.url());
      if (
        browserRequest.method() === "GET" &&
        url.pathname.startsWith("/api/")
      ) {
        browserApiGets.push(url.pathname + url.search);
      }
    });

    await page.goto("/");
    await instant(page, async () => {
      await page.locator(`a[href="${variant.path}"]`).click();
      await expect(variant.instantly(page)).toBeVisible();
    });

    await expect(taskRow(page, ACME_TASK)).toBeVisible();
    await expect(page.getByTestId(variant.shellTestId)).toBeHidden();
    await page.waitForLoadState("networkidle");

    const requestCounts = browserApiGets.reduce<Record<string, number>>(
      (counts, url) => {
        const path = url.split("?")[0] ?? url;
        counts[path] = (counts[path] ?? 0) + 1;
        return counts;
      },
      {},
    );
    expect(requestCounts).toEqual({
      "/api/insights": 1,
      "/api/labels": 1,
      "/api/me": 1,
      "/api/projects": 1,
      "/api/tasks": 1,
      "/api/teams": 1,
    });
  });

  test(`${variant.path} refreshes the open detail editor when the tab regains focus`, async ({
    context,
    page,
  }) => {
    const initialTitle = `${variant.path} focus source ${Date.now()}`;
    const updatedTitle = `${variant.path} focus result ${Date.now()}`;

    await page.goto(variant.path);
    await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
    await page.getByRole("button", { name: "New task" }).click();
    await page.getByPlaceholder("Task title").fill(initialTitle);
    await page.getByRole("button", { name: "Create task" }).click();
    await expect(detailTitle(page)).toHaveValue(initialTitle);

    const editorPage = await context.newPage();
    await editorPage.goto(variant.path);
    await expect(taskRow(editorPage, initialTitle)).toBeVisible();
    await taskRow(editorPage, initialTitle).click();

    const updateResponse = editorPage.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname.startsWith("/api/tasks/"),
    );
    await detailTitle(editorPage).fill(updatedTitle);
    await detailTitle(editorPage).blur();
    await updateResponse;

    // Make the first page's task entry stale while it remains in the background.
    await editorPage.waitForTimeout(5_100);
    await page.bringToFront();
    // Headless Chromium keeps every Page visible, so switching Pages does not
    // emit the browser signal that a real tab switch does.
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("visibilitychange"));
    });

    await expect(taskRow(page, updatedTitle)).toBeVisible();
    await expect(detailTitle(page)).toHaveValue(updatedTitle);
  });

  test(`${variant.path} inserts a created task into matching cached lists without refetching them`, async ({
    page,
  }) => {
    const marker = `${variant.path.slice(1)}-created-${Date.now()}`;
    await page.goto(variant.path);
    await expect(page.getByRole("button", { name: "New task" })).toBeVisible();

    const search = page.getByPlaceholder("Search tasks, labels…");
    await search.fill(marker);
    const filteredTasks = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === "GET" &&
        url.pathname === "/api/tasks" &&
        url.searchParams.get("q") === marker
      );
    });
    await search.press("Enter");
    await filteredTasks;
    await page.waitForLoadState("networkidle");

    const browserApiGets: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (request.method() === "GET" && url.pathname.startsWith("/api/")) {
        browserApiGets.push(url.pathname + url.search);
      }
    });

    await page.getByRole("button", { name: "New task" }).click();
    await page.getByPlaceholder("Task title").fill(marker);
    await page.getByRole("button", { name: "Create task" }).click();

    await expect(taskRow(page, marker)).toBeVisible();
    await expect(detailTitle(page)).toHaveValue(marker);
    await expect
      .poll(() => browserApiGets.includes("/api/insights"))
      .toBe(true);
    expect(browserApiGets.some((url) => url.startsWith("/api/tasks"))).toBe(
      false,
    );
  });
}

test("Lane SPA switches team without asking about, or showing, the old one", async ({
  page,
}) => {
  await page.goto("/lane-spa");
  await expect(taskRow(page, ACME_TASK)).toBeVisible();
  // Something of the old team's own to carry over: an open detail names a task
  // the new team does not have.
  await taskRow(page, ACME_TASK).click();
  await expect(detailTitle(page)).toHaveValue(ACME_TASK);
  await page.waitForLoadState("networkidle");

  const teamsAsked: (string | undefined)[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) {
      teamsAsked.push(request.headers()["x-team-id"]);
    }
  });

  await page.getByRole("button", { name: new RegExp(ACME_TEAM) }).click();
  await page.getByRole("menuitem", { name: new RegExp(GROWTH_TEAM) }).click();

  await expect(taskRow(page, GROWTH_TASK)).toBeVisible();
  await expect(
    page.getByRole("button", { name: new RegExp(GROWTH_TEAM) }),
  ).toBeVisible();
  await expect(page.getByText(ACME_TASK)).toHaveCount(0);
  await expect(detailTitle(page)).toHaveCount(0);

  await taskRow(page, GROWTH_TASK).click();
  await expect(detailTitle(page)).toHaveValue(GROWTH_TASK);

  await page.waitForLoadState("networkidle");
  expect(new Set(teamsAsked)).toEqual(new Set([GROWTH_TEAM_ID]));
});

test("Lane SPA reads nothing for a session that is signing out", async ({
  page,
}) => {
  await page.goto("/lane-spa");
  await expect(taskRow(page, ACME_TASK)).toBeVisible();
  await page.waitForLoadState("networkidle");

  const requests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) {
      requests.push(url.pathname);
    }
  });

  await page.getByRole("button", { name: /Maya Chen/ }).last().click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(taskRow(page, ACME_TASK)).toHaveCount(0);
  await page.waitForLoadState("networkidle");

  expect(requests).toEqual([]);

  await page.getByRole("button", { name: "Continue as Maya" }).click();
  await expect(taskRow(page, ACME_TASK)).toBeVisible();
});

test("Lane SPA keeps a newer title draft when an earlier save completes", async ({
  page,
}) => {
  const initialTitle = `Lane edit source ${Date.now()}`;
  const submittedTitle = `Lane submitted ${Date.now()}`;
  const newerDraft = `Lane newer draft ${Date.now()}`;
  let releaseWrite!: () => void;
  let markWriteStarted!: () => void;
  const writeStarted = new Promise<void>((resolve) => {
    markWriteStarted = resolve;
  });
  const writeCanFinish = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });

  await page.route("**/api/tasks/*", async (route) => {
    if (route.request().method() !== "PATCH") {
      await route.continue();
      return;
    }

    markWriteStarted();
    await writeCanFinish;
    await route.continue();
  });

  await page.goto("/lane-spa");
  await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByPlaceholder("Task title").fill(initialTitle);
  await page.getByRole("button", { name: "Create task" }).click();

  const title = detailTitle(page);
  await expect(title).toHaveValue(initialTitle);
  await title.fill(submittedTitle);
  await title.blur();
  await writeStarted;

  const detail = page
    .locator("aside")
    .filter({ has: page.locator("textarea") });
  await expect(detail.getByText("Saving…")).toBeVisible();
  await expect(
    detail
      .getByRole("button", { name: "Unassigned", exact: true })
      .locator(".animate-spin"),
  ).toHaveCount(0);
  await expect(
    detail
      .getByRole("button", { name: "No project", exact: true })
      .locator(".animate-spin"),
  ).toHaveCount(0);

  await title.focus();
  await title.fill(newerDraft);
  releaseWrite();

  await expect(page.getByText("Saved")).toBeVisible();
  await expect(title).toHaveValue(newerDraft);
});

test("Lane SPA starts the reads of one component together", async ({ page }) => {
  // Hold back the first read of the sidebar and of the detail: the ones after it
  // must not be waiting for it.
  const held: (() => void)[] = [];
  const requested: string[] = [];
  page.on("request", (request) => {
    requested.push(new URL(request.url()).pathname);
  });
  await page.route(/\/api\/(insights|tasks\/[^/]+)$/, async (route) => {
    await new Promise<void>((resolve) => held.push(resolve));
    await route.continue();
  });

  await page.goto("/lane-spa");
  await expect.poll(() => requested).toContain("/api/insights");
  await expect.poll(() => requested).toContain("/api/projects");
  await expect.poll(() => requested).toContain("/api/labels");
  held.shift()?.();

  await taskRow(page, ACME_TASK).click();
  await expect.poll(() => requested).toContain("/api/members");
  for (const release of held.splice(0)) {
    release();
  }

  await expect(detailTitle(page)).toHaveValue(ACME_TASK);
});

test("Lane SPA refreshes the open detail with the rest", async ({ page }) => {
  await page.goto("/lane-spa");
  await taskRow(page, ACME_TASK).click();
  await expect(detailTitle(page)).toHaveValue(ACME_TASK);
  await page.waitForLoadState("networkidle");

  const detailRead = page.waitForRequest((request) =>
    /\/api\/tasks\/[^/]+$/.test(new URL(request.url()).pathname),
  );
  await page.getByRole("button", { name: "Refresh workspace" }).click();
  await detailRead;
});

test("Relay refreshes a task list its store already has", async ({ page }) => {
  await page.goto("/relay");
  await expect(taskRow(page, ACME_TASK)).toBeVisible();
  await page.waitForLoadState("networkidle");

  const listRead = page.waitForRequest((request) =>
    (request.postData() ?? "").includes("RelayTasksQuery"),
  );
  await page.getByRole("button", { name: "Refresh workspace" }).click();
  await listRead;
});

test("React Query SPA converges a mutation with browser invalidation", async ({
  page,
}) => {
  await page.goto("/react-query");
  await expect(taskRow(page, ACME_TASK)).toBeVisible();

  const title = `React Query SPA mutation ${Date.now()}`;
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByPlaceholder("Task title").fill(title);
  await page.getByRole("button", { name: "Create task" }).click();
  await expect(taskRow(page, title)).toBeVisible();

  const browserApiGets: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname.startsWith("/api/")) {
      browserApiGets.push(url.pathname + url.search);
    }
  });

  const detail = page.locator("aside").filter({ has: page.locator("textarea") });
  await detail.getByRole("button", { name: "Status: Todo" }).click();
  await page.getByRole("button", { name: "In progress", exact: true }).click();

  await expect(
    detail.getByRole("button", { name: "Status: In progress" }),
  ).toBeVisible();
  await expect(page.getByText("Saved")).toBeVisible();
  await expect
    .poll(() => browserApiGets.includes("/api/insights"))
    .toBe(true);
  // The optimistic task result is safe for this unfiltered list. Only the
  // derived aggregate needs a round trip; refetching the task/list is noise.
  expect(browserApiGets.some((url) => url.startsWith("/api/tasks"))).toBe(
    false,
  );
});
