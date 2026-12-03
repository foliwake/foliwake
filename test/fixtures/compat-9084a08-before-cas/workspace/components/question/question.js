// Standalone question card (markdown-authoring-plan.md §8–§10).
// Enhances the generated HTML with a check/retry flow and a status region.
// All text of the question stays in the generated HTML; this module only reads
// it by named fields. New controls are built first and attached last; the
// <details> with the answer is hidden only after everything else succeeded.
// Without this module the radios, the answer and the explanation stay visible.

const STRINGS = {
  ru: { check: 'Проверить', retry: 'Попробовать ещё раз', correct: 'Верно', wrong: 'Неверно', markCorrect: 'Верный ответ', markWrong: 'Ошибка', answer: 'Верный ответ: ' },
  en: { check: 'Check', retry: 'Try again', correct: 'Correct', wrong: 'Not quite', markCorrect: 'Correct answer', markWrong: 'Wrong answer', answer: 'Correct answer: ' },
};

// Same rule as the generator: the page language (primary subtag); the
// generator only renders a question for ru or en.
function strings() {
  const primary = (document.documentElement.lang || 'en').toLowerCase().split('-')[0];
  return STRINGS[primary] ?? STRINGS.en;
}

// One initialization per root, even if init is called again.
const initialized = new WeakSet();

const field = (owner, name) => owner.querySelector(`:scope > [data-field="${name}"]`);

function element(tag, properties = {}, text = null) {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  if (text !== null) node.textContent = text;
  return node;
}

export default function init(root) {
  if (initialized.has(root)) return;
  const TEXT = strings();
  const form = field(root, 'question');
  const fieldset = form?.querySelector(':scope > fieldset');
  const optionList = fieldset && field(fieldset, 'options');
  const explanation = form && field(form, 'explanation');
  const correct = form?.dataset.correct;
  if (!form || !optionList || !explanation || !correct) throw new Error('question: incomplete question markup');
  const options = [...optionList.querySelectorAll(':scope > [data-item]')].map((label) => ({
    label,
    id: label.dataset.optionId,
    input: label.querySelector(':scope > input[type="radio"]'),
  }));
  if (options.length < 2 || options.some((option) => !option.input || !option.id)) throw new Error('question: incomplete answer options');
  const right = options.find((option) => option.id === correct);
  if (!right) throw new Error('question: the correct answer is not an option');
  const feedback = field(explanation, 'feedback')?.textContent ?? '';
  const rightText = right.label.querySelector(':scope > [data-field="text"]')?.textContent ?? '';

  // Build everything first.
  const actions = element('div', { className: 'question-actions' });
  const check = element('button', { type: 'submit', className: 'question-check', disabled: true }, TEXT.check);
  const retry = element('button', { type: 'button', className: 'question-retry', hidden: true }, TEXT.retry);
  actions.append(check, retry);
  const status = element('div', { className: 'question-feedback', tabIndex: -1 });
  status.setAttribute('role', 'status');

  const selected = () => options.find((option) => option.input.checked) ?? null;
  const clearMarks = () => {
    for (const option of options) {
      delete option.label.dataset.result;
      option.label.querySelector(':scope > .question-mark')?.remove();
    }
  };
  // Marks are text (✓ / ×) with an accessible name, not colour alone.
  const mark = (option, result) => {
    option.label.dataset.result = result;
    const sign = element('span', { className: 'question-mark' }, result === 'correct' ? '✓' : '×');
    sign.setAttribute('role', 'img');
    sign.setAttribute('aria-label', result === 'correct' ? TEXT.markCorrect : TEXT.markWrong);
    option.label.append(sign);
  };

  const onChange = () => {
    check.disabled = selected() === null;
  };
  const onSubmit = (event) => {
    event.preventDefault();
    const choice = selected();
    if (!choice || form.dataset.state === 'checked') return;
    const isRight = choice === right;
    form.dataset.state = 'checked';
    for (const option of options) option.input.disabled = true;
    clearMarks();
    mark(right, 'correct');
    if (!isRight) mark(choice, 'wrong');
    const lines = [element('p', { className: 'question-verdict' }, isRight ? TEXT.correct : TEXT.wrong)];
    if (!isRight) lines.push(element('p', {}, `${TEXT.answer}${rightText}`));
    if (feedback) lines.push(element('p', {}, feedback));
    status.dataset.result = isRight ? 'correct' : 'wrong';
    status.replaceChildren(...lines);
    check.hidden = true;
    retry.hidden = false;
    // The check button disappears: focus the result so it is read out; the
    // retry button is the next tab stop.
    status.focus();
  };
  const onRetry = () => {
    delete form.dataset.state;
    clearMarks();
    for (const option of options) {
      option.input.disabled = false;
      option.input.checked = false;
    }
    delete status.dataset.result;
    status.replaceChildren();
    retry.hidden = true;
    check.hidden = false;
    check.disabled = true;
    options[0].input.focus();
  };

  // Attach last.
  form.addEventListener('change', onChange);
  form.addEventListener('submit', onSubmit);
  retry.addEventListener('click', onRetry);
  explanation.after(status, actions);
  // The answer is shown through the check flow from now on.
  explanation.hidden = true;
  onChange();
  root.classList.add('question-enhanced');
  initialized.add(root);
}
