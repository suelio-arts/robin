import * as core from "@actions/core";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { parseOutcomeMarker } from "./outcome";
import {
  ReviewTarget,
  handleReviewFailure,
  postSkippedReceipt,
  resolveReviewTarget,
} from "./review-run";

const HEAD = "a".repeat(40);
const STALE = "b".repeat(40);

function mockOctokit(createReviewResult: unknown = {data: {id: 99, html_url: "https://gh/r/1#pullrequestreview-99"}}) {
  const createReview = jest.fn().mockResolvedValue(createReviewResult);
  const get = jest.fn();
  return {
    createReview,
    get,
    octokit: {
      paginate: jest.fn().mockResolvedValue([]),
      rest: {
        pulls: {get, createReview, listReviews: {}, dismissReview: jest.fn().mockResolvedValue({})},
      },
    },
  };
}

function outputs(setOutput: jest.SpyInstance): Record<string, string> {
  return Object.fromEntries(setOutput.mock.calls.map(([name, value]) => [name, value]));
}

const target: ReviewTarget = {owner: "o", repo: "r", pullNumber: 7, headSha: HEAD, baseSha: "c".repeat(40)};

describe("terminal review outcomes", () => {
  let setOutput: jest.SpyInstance;
  let setFailed: jest.SpyInstance;
  let warning: jest.SpyInstance;

  beforeEach(() => {
    setOutput = jest.spyOn(core, "setOutput").mockImplementation(() => undefined);
    setFailed = jest.spyOn(core, "setFailed").mockImplementation(() => undefined);
    warning = jest.spyOn(core, "warning").mockImplementation(() => undefined);
    jest.spyOn(core, "info").mockImplementation(() => undefined);
    jest.spyOn(core, "error").mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it("resolves a target only when the head still matches", async () => {
    const {octokit, get} = mockOctokit();
    get.mockResolvedValue({data: {head: {sha: HEAD}, base: {sha: "c".repeat(40)}}});

    await expect(resolveReviewTarget(octokit, "o", "r", 7, HEAD)).resolves.toEqual(target);
    expect(outputs(setOutput)).toEqual({});
  });

  it("posts nothing and reports stale-head at the current head when the PR advanced", async () => {
    const {octokit, get, createReview} = mockOctokit();
    get.mockResolvedValue({data: {head: {sha: HEAD}, base: {sha: "c".repeat(40)}}});

    await expect(resolveReviewTarget(octokit, "o", "r", 7, STALE)).rejects.toThrow("head advanced");

    expect(createReview).not.toHaveBeenCalled();
    expect(outputs(setOutput)).toEqual({
      outcome: "stale-head",
      head: HEAD,
      "review-id": "",
      "review-url": "",
      high: "",
      medium: "",
      low: "",
      suggestions: "",
    });
  });

  it("reports no outcome at all for a malformed expected head sha", async () => {
    const {octokit, get, createReview} = mockOctokit();
    get.mockResolvedValue({data: {head: {sha: HEAD}, base: {sha: "c".repeat(40)}}});

    // A configuration error is not "the PR advanced": calling it stale-head
    // would send the consumer looking for a newer head that never existed.
    await expect(resolveReviewTarget(octokit, "o", "r", 7, "not-a-sha")).rejects.toThrow(
      "must be a full 40-character lowercase hexadecimal SHA"
    );

    expect(createReview).not.toHaveBeenCalled();
    expect(setOutput).not.toHaveBeenCalled();
  });

  it.each([
    "provider timeout",
    "codex subscription quota exhausted. Re-request with /robin after recovery.",
    "antigravity subscription rate limit reached. Re-request with /robin after recovery.",
  ])("posts an explicit incomplete receipt for %s and fails the job", async (message) => {
    const {octokit, createReview} = mockOctokit();

    const posted = await handleReviewFailure({
      octokit,
      target,
      message,
      command: "review",
    });

    expect(posted).toEqual({id: 99, url: "https://gh/r/1#pullrequestreview-99", counts: {high: 0, medium: 0, low: 0, suggestions: 0}});
    expect(createReview).toHaveBeenCalledTimes(1);
    const body = createReview.mock.calls[0][0].body;
    expect(body).toContain(message);
    expect(createReview.mock.calls[0][0].event).toBe("COMMENT");
    expect(parseOutcomeMarker(body)).toEqual({
      outcome: "incomplete",
      head: HEAD,
      counts: {high: 0, medium: 0, low: 0, suggestions: 0},
    });
    expect(setFailed).toHaveBeenCalledWith(message);
    expect(outputs(setOutput)).toMatchObject({outcome: "incomplete", head: HEAD, "review-id": "99", high: "0"});
  });

  it("writes a prominent GitHub Actions job summary on failure when GITHUB_STEP_SUMMARY is set", async () => {
    const dir = await mkdtemp(join(tmpdir(), "robin-summary-"));
    const summaryFile = join(dir, "summary.md");
    await writeFile(summaryFile, "");
    const prior = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = summaryFile;
    try {
      const {octokit} = mockOctokit();
      const reason = "Robin Deploy completion failed: Deploy API did not finish a nonempty text completion from the requested model";
      await handleReviewFailure({octokit, target, message: reason, command: "review"});
      const summary = await readFile(summaryFile, "utf8");
      expect(summary).toContain("Robin Review Failed");
      expect(summary).toContain(`#${target.pullNumber}`);
      expect(summary).toContain("https://gh/r/1#pullrequestreview-99");
      expect(summary).toContain(reason);
      expect(setFailed).toHaveBeenCalledWith(reason);
    } finally {
      if (prior === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = prior;
      await rm(dir, {recursive: true, force: true});
    }
  });

  it("posts nothing when no validated target exists", async () => {
    const {octokit, createReview} = mockOctokit();

    await handleReviewFailure({
      octokit,
      target: undefined,
      message: "Pull request head advanced",
      command: "review",
    });

    expect(createReview).not.toHaveBeenCalled();
    expect(outputs(setOutput)).toEqual({});
    expect(setFailed).toHaveBeenCalled();
  });

  it("fails the job when the incomplete receipt cannot be posted", async () => {
    const {octokit, createReview} = mockOctokit();
    createReview.mockRejectedValue(new Error("403"));

    await handleReviewFailure({octokit, target, message: "boom", command: "review"});

    expect(setFailed).toHaveBeenCalledWith("Could not post incomplete review: Error: 403");
    expect(outputs(setOutput)).toMatchObject({outcome: "incomplete", head: HEAD, "review-id": ""});
  });

  it("posts a head-bound skipped receipt for a head with nothing reviewable", async () => {
    const {octokit, createReview} = mockOctokit();

    await postSkippedReceipt(octokit, target, "only whitespace changed.");

    expect(createReview).toHaveBeenCalledWith(
      expect.objectContaining({owner: "o", repo: "r", pull_number: 7, event: "COMMENT"})
    );
    expect(parseOutcomeMarker(createReview.mock.calls[0][0].body)).toEqual({
      outcome: "skipped",
      head: HEAD,
      counts: {high: 0, medium: 0, low: 0, suggestions: 0},
    });
    expect(outputs(setOutput)).toMatchObject({outcome: "skipped", head: HEAD});
    expect(warning).not.toHaveBeenCalled();
  });
});
