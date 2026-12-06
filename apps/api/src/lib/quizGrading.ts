// Grading for a whole quiz submitted at once (submitQuiz). Pure so the
// rules are unit-tested without a database.

export type GradableQuestion = {
  id: string;
  points: number;
  options: { id: string; isCorrect: boolean }[];
};

export type SubmittedAnswer = { questionId: string; selectedOptionIds: string[] };

export type GradedAnswer = {
  questionId: string;
  selectedOptionIds: string[];
  isCorrect: boolean;
  pointsAwarded: number;
};

// Correct only when the picked option ids are exactly the set of correct
// ones: no missing choice on a multi-select question, no extra one either.
export function isAnswerCorrect(correctOptionIds: string[], selectedOptionIds: string[]): boolean {
  const correct = new Set(correctOptionIds);
  const selected = new Set(selectedOptionIds);
  return correct.size === selected.size && [...correct].every((id) => selected.has(id));
}

// Grades every question of the quiz. A question left unanswered scores 0
// (stored with no selection); answers for questions that are not part of
// this quiz, and option ids that do not belong to their question, are
// ignored, so a client can never add points by sending foreign ids.
export function gradeQuiz(questions: GradableQuestion[], submitted: SubmittedAnswer[]) {
  const byQuestion = new Map<string, string[]>();
  for (const a of submitted) byQuestion.set(a.questionId, a.selectedOptionIds ?? []);

  const answers: GradedAnswer[] = questions.map((q) => {
    const optionIds = new Set(q.options.map((o) => o.id));
    const selectedOptionIds = [...new Set(byQuestion.get(q.id) ?? [])].filter((id) => optionIds.has(id));
    const correctIds = q.options.filter((o) => o.isCorrect).map((o) => o.id);
    const isCorrect = selectedOptionIds.length > 0 && isAnswerCorrect(correctIds, selectedOptionIds);
    return { questionId: q.id, selectedOptionIds, isCorrect, pointsAwarded: isCorrect ? q.points : 0 };
  });

  return {
    answers,
    score: answers.reduce((sum, a) => sum + a.pointsAwarded, 0),
    maxScore: questions.reduce((sum, q) => sum + q.points, 0),
  };
}
