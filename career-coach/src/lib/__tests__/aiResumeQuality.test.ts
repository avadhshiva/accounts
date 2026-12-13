import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiUnavailableError, analyzeResume } from "../ai";

const resumeText =
  "Built a Python project for testing. Used Git and SQL in coursework.";

const input = {
  resumeText,
  role: "Junior Software Developer",
};

const validResponse = {
  score: 72,
  summary: "The resume demonstrates relevant foundational skills.",
  strengths: [
    "Python is mentioned.",
    "A project is documented.",
    "Git and SQL are included.",
  ],
  gaps: [
    "Add more project detail.",
    "Explain individual contributions.",
    "Include verifiable outcomes where available.",
  ],
  rewrites: [
    {
      original: "Built a Python project for testing.",
      improved: "Developed a Python project for testing.",
    },
  ],
  keywordsToAdd: [
    "Recommended: data structures",
    "Recommended: REST APIs",
    "Recommended: unit testing",
    "Recommended: debugging",
    "Recommended: software design",
  ],
};

function geminiResponse(payload: unknown) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ text: JSON.stringify(payload) }],
          },
        },
      ],
    }),
    { status: 200 },
  );
}

function mockGemini(payload: unknown) {
  const fetchMock = vi.fn(async () => geminiResponse(payload));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.stubEnv("GEMINI_API_KEY", "test-gemini-key");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("ALLOW_MOCK_AI", "");
  vi.stubEnv("NODE_ENV", "test");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Resume Studio quality safeguards", () => {
  it("uses adaptive experience assessment and balanced scoring instructions", async () => {
    const fetchMock = mockGemini(validResponse);

    await analyzeResume(input);

    expect(fetchMock).toHaveBeenCalledTimes(1);

    const request = JSON.parse(
      String(fetchMock.mock.calls[0][1]?.body),
    );

    const prompt = request.contents[0].parts[0].text as string;

    expect(prompt).toContain("EXPERIENCE MODE: ADAPTIVE");
    expect(prompt).toContain("SCORING APPROACH: BALANCED");
    expect(prompt).toContain("Experienced professional");
    expect(prompt).toContain("Never invent");
  });

  it("accepts rewrites whose original text exists in the submitted resume", async () => {
    mockGemini(validResponse);

    const result = await analyzeResume(input);

    expect(result.provider).toBe("gemini");
    expect(result.rewrites).toHaveLength(1);
    expect(result.rewrites[0].original).toBe(
      "Built a Python project for testing.",
    );
  });

  it("rejects rewrites whose original text is absent from the resume", async () => {
    mockGemini({
      ...validResponse,
      rewrites: [
        {
          original: "Managed a team of 20 engineers.",
          improved: "Led a team of 20 engineers.",
        },
      ],
    });

    await expect(analyzeResume(input)).rejects.toBeInstanceOf(
      AiUnavailableError,
    );
  });

  it("rejects responses with an incorrect number of recommended keywords", async () => {
    mockGemini({
      ...validResponse,
      keywordsToAdd: ["Recommended: data structures"],
    });

    await expect(analyzeResume(input)).rejects.toBeInstanceOf(
      AiUnavailableError,
    );
  });
});
