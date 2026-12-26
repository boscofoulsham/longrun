import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guessJob, loadJobs } from "../src/jobs.ts";

let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "longrun-jobs-"));
});
afterEach(() => rm(repo, { recursive: true, force: true }));

const addJob = async (name: string, text: string): Promise<void> => {
  await mkdir(join(repo, ".longrun", "jobs"), { recursive: true });
  await writeFile(join(repo, ".longrun", "jobs", name), text);
};

describe("loadJobs", () => {
  it("every built-in type has words and all three sections", async () => {
    const jobs = await loadJobs(repo);
    expect(jobs.map((j) => j.name).sort()).toEqual(["code", "document", "growth", "research"]);
    for (const j of jobs) for (const part of [j.description, j.plan, j.done, j.check, j.words[0]]) expect(part).toBeTruthy();
  });

  it("a user's file adds a type or replaces a built-in one", async () => {
    await addJob("legal.md", "---\nname: legal\ndescription: d\nwords: [contract, report]\n---\n## Done\n- signed off\n");
    await addJob("code.md", "---\nname: code\nwords: [fix]\n---\n## Done\n- mine\n");
    const jobs = await loadJobs(repo);
    expect(jobs).toHaveLength(5);
    expect(jobs.find((j) => j.name === "code")?.done).toBe("- mine");
    expect(guessJob("Write a report on the contract", jobs).name).toBe("legal");
  });

  it("names the file when it cannot be used", async () => {
    await addJob("bad.md", "---\nname: bad\n---\n## Plan\nx\n");
    await expect(loadJobs(repo)).rejects.toThrow(/bad\.md.*## Done/);
  });
});

describe("guessJob", () => {
  it.each([
    ["Fix the crash when the CSV has an empty row", "code"],
    ["Refactor src/report.ts", "code"],
    ["Add a --json flag to the command line tool and test it", "code"],
    ["Which open source vector database should we use for 10m rows? Compare three with sources", "research"],
    ["Find out why churn rose in March using the files in data/", "research"],
    ["Plan a launch campaign for the new water bottle with a budget of 500 pounds", "growth"],
    ["Write a cold email sequence for plumbers in Leeds", "growth"],
    ["Write a one-page memo to the board asking for two more engineers", "document"],
    ["Turn these meeting notes into a letter to the landlord", "document"],
    ["Make it nicer", "document"],
  ])("%s -> %s", async (goal, type) => {
    expect(guessJob(goal, await loadJobs(repo)).name).toBe(type);
  });

  it("uses the repository's files only when the words say nothing", async () => {
    const jobs = await loadJobs(repo);
    expect(guessJob("Add dark mode", jobs, ["src/main.ts"]).name).toBe("code");
    expect(guessJob("Write a memo to the board", jobs, ["src/main.ts"]).name).toBe("document");
  });
});
