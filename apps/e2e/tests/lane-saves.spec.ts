import { expect, test, type Route } from "@playwright/test";

for (const [path, status] of [
  ["/lane", "In review"],
  ["/lane-spa", "In review"],
  ["/lane", "Done"], // Also moves the Completed count.
]) {
  test(`${path} keeps ${status} when the earlier save arrives last`, async ({
    page,
    request,
  }) => {
    const title = `Overlapping saves ${Date.now()}`;
    const created = await request.post("/api/tasks", {
      data: { title, priority: "urgent" },
    });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const endpoint = `/api/tasks/${id}`;

    try {
      await page.goto(path);
      const taskRow =
        path === "/lane"
          ? page.locator(`[data-task-id="${id}"]`)
          : page.getByRole("button", { name: new RegExp(title) });
      const open = path === "/lane" ? taskRow.getByRole("link") : taskRow;
      await open.click();
      const detail = page
        .locator("aside")
        .getByRole("button", { name: /^Status:/ });
      const row = taskRow.getByRole("button", { name: /^Status:/ });
      await expect(detail).toHaveAccessibleName("Status: Todo");
      await expect(row).toHaveAccessibleName("Status: Todo");

      // Let the server finish the first write before starting the second.
      // Hold only its response, so the row's save reaches the browser first.
      let capture!: (route: Route) => void;
      const first = new Promise<Route>((resolve) => {
        capture = resolve;
      });
      await page.route(`**${endpoint}`, capture, { times: 1 });
      await detail.click();
      await page
        .getByRole("button", { name: "In progress", exact: true })
        .click();
      const route = await first;
      const earlier = await route.fetch();
      expect((await earlier.json()).task.status).toBe("in_progress");

      const second = page.waitForResponse(endpoint);
      await row.click();
      await page.getByRole("button", { name: status, exact: true }).click();
      const later = await second;
      const { task, insights } = await later.json();
      expect(task.status).toBe(status === "Done" ? "done" : "in_review");
      await route.fulfill({ response: earlier });

      // Wait for the detail action to settle past its optimistic state.
      await expect(page.getByText("Saved")).toBeVisible();
      await expect(detail).toHaveAccessibleName(`Status: ${status}`);
      await expect(row).toHaveAccessibleName(`Status: ${status}`);
      if (status === "Done") {
        await expect(page.getByRole("link", { name: /^Completed/ }))
          .toHaveAccessibleName(`Completed ${insights.completed}`);
      }
    } finally {
      await request.delete(endpoint);
    }
  });
}
