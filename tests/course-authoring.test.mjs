import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

async function loadAuthoring(stored = {}) {
  const source = await readFile(new URL("../public/course-authoring.js", import.meta.url), "utf8");
  const values = new Map(Object.entries(stored));
  const context = {
    window: {},
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value)
    },
    navigator: {},
    document: {},
    console,
    setTimeout
  };
  vm.runInNewContext(source, context);
  return { authoring: context.window.LifepaneCourseAuthoring, values };
}

const fallbackUnit = {
  id: "unit-1",
  number: "1",
  title: "Foundations",
  sourceNote: "Slides 1 through 4"
};

const importedCourse = {
  units: [{
    id: "unit-2",
    number: "2",
    title: "New material",
    sourceNote: "Lecture 5",
    lessons: [{
      id: "lesson-2-1",
      number: "2.1",
      title: "A complete lesson",
      shortTitle: "Complete lesson",
      minutes: 25,
      summary: "Learn the new topic.",
      mentalModel: "Think of the topic as a small system.",
      keyIdeas: [{ title: "One idea", body: "One explanation" }],
      commonMistake: "Do not reverse the relationship.",
      workedExample: { title: "Trace it", content: "input -> output", steps: ["Follow the input"] },
      article: {
        objectives: ["Explain the topic"],
        sections: [{ title: "The topic", paragraphs: ["A complete explanation."] }],
        reusableMethod: { title: "Trace the system", steps: ["Name the input"] },
        retrievalChecks: [{ question: "What enters?", answer: "The input." }],
        mastery: ["I can trace the system."]
      },
      questions: {
        multipleChoice: [{ prompt: "What enters?", choices: ["Input", "Output"], answer: 0, explanation: "The input enters." }],
        coding: [{ prompt: "Write it", context: "Use x1", starter: "", solution: "add x1,x1,x2", hint: "Use add", required: ["add x1,x1,x2"] }]
      }
    }]
  }]
};

test("prompt includes the current course organization and exact JSON contract", async () => {
  const { authoring } = await loadAuthoring();
  const prompt = authoring.buildPrompt({
    courseCode: "CS 101",
    courseName: "Computer Architecture",
    coding: true,
    fallbackUnit
  }, [{ id: "intro", number: "1.1", title: "Introduction" }]);

  assert.match(prompt, /Unit 1: Foundations/);
  assert.match(prompt, /1\.1: Introduction/);
  assert.match(prompt, /mentalModel/);
  assert.match(prompt, /Return only valid JSON/);
  assert.match(prompt, /required/);
});

test("normalizes an imported coding unit into the live page data shape", async () => {
  const { authoring } = await loadAuthoring();
  const normalized = authoring.normalizeImport(importedCourse, true);
  const entry = normalized[0].lessons[0];

  assert.equal(entry.lesson.unitTitle, "New material");
  assert.equal(entry.lesson.plainEnglish, "Think of the topic as a small system.");
  assert.equal(entry.article.sections[0].paragraphs[0], "A complete explanation.");
  assert.equal(entry.questions.concepts[0].answer, 0);
  assert.deepEqual(Array.from(entry.questions.codes[0].required), ["addx1,x1,x2"]);
});

test("loads saved imports without replacing built-in lessons", async () => {
  const { authoring } = await loadAuthoring({ imports: JSON.stringify(await (async () => {
    const { authoring: normalizer } = await loadAuthoring();
    return normalizer.normalizeImport(importedCourse, false);
  })()) });
  const data = {
    lessons: [{ id: "intro", title: "Introduction" }],
    lessonArticles: { intro: {} },
    questionBank: { intro: [] }
  };

  authoring.applyStored(data, { storageKey: "imports" });
  assert.deepEqual(Array.from(data.lessons, (lesson) => lesson.id), ["intro", "lesson-2-1"]);
  assert.equal(data.questionBank["lesson-2-1"].concepts[0].prompt, "What enters?");
});

test("uses one question-type policy for every course", async () => {
  const { authoring } = await loadAuthoring();
  const csePrompt = authoring.buildPrompt({ courseCode: "CS 101", courseName: "Computer Architecture", fallbackUnit }, []);
  const badmPrompt = authoring.buildPrompt({ courseCode: "BUS 101", courseName: "Managerial Accounting", fallbackUnit }, []);

  const universalRule = "You decide which mix of multiple-choice, true/false, short-answer, and coding questions";
  assert.match(csePrompt, new RegExp(universalRule));
  assert.match(badmPrompt, new RegExp(universalRule));
  assert.doesNotMatch(csePrompt, /For every lesson, also create several practical coding questions/);
  assert.doesNotMatch(badmPrompt, /Do not create coding questions/);
});

test("replace-mode saved imports remove bundled lessons", async () => {
  const { authoring: normalizer } = await loadAuthoring();
  const groups = normalizer.normalizeImport(importedCourse);
  const { authoring } = await loadAuthoring({ imports: JSON.stringify({ mode: "replace", groups }) });
  const data = {
    lessons: [{ id: "bundled", title: "Bundled lesson" }],
    lessonArticles: { bundled: {} },
    questionBank: { bundled: [] }
  };

  authoring.applyStored(data, { storageKey: "imports" });
  assert.deepEqual(Array.from(data.lessons, (lesson) => lesson.id), ["lesson-2-1"]);
  assert.equal(data.lessonArticles.bundled, undefined);
});

test("rejects an incomplete lesson before it reaches local storage", async () => {
  const { authoring } = await loadAuthoring();
  assert.throws(
    () => authoring.normalizeImport({ units: [{ number: "2", title: "Broken", lessons: [{ title: "Missing article" }] }] }, false),
    /mentalModel/
  );
});
