// Lesson player (content-components.md §4.5, §8.2).
// Enhances the generated lesson HTML: one step at a time with previous/next
// controls and a step counter, and a check/retry flow for each question with
// its feedback announced in a status region. All teaching text stays in the
// generated HTML; this module only reads it by named fields and adds
// controls. New UI is built first and attached last; steps are hidden only
// after everything else succeeded. Without this module every step stays
// readable in order and each question's answer is in its <details>.

const TEXT = {
  navigation: 'Шаги урока',
  previous: 'Назад',
  next: 'Далее',
  progress: (current, total) => `Шаг ${current} из ${total}`,
  check: 'Проверить',
  retry: 'Попробовать ещё раз',
  correct: 'Верно',
  wrong: 'Разберёмся',
  markCorrect: 'Верный ответ',
  markWrong: 'Ошибка',
};

// One initialization per root, even if init is called again.
const initialized = new WeakSet();

const field = (owner, name) => owner.querySelector(`:scope > [data-field="${name}"]`);

function element(tag, properties = {}, text = null) {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  if (text !== null) node.textContent = text;
  return node;
}

// Reads one question form and builds its controls. Returns {attach} or throws
// when the generated structure is not there.
function prepareQuestion(form) {
  const fieldset = form.querySelector(':scope > fieldset');
  const optionList = fieldset && field(fieldset, 'options');
  const explanation = field(form, 'explanation');
  const correct = form.dataset.correct;
  if (!optionList || !explanation || !correct) throw new Error('lesson: incomplete question markup');
  const options = [...optionList.querySelectorAll(':scope > [data-item]')].map((label) => ({
    label,
    id: label.dataset.optionId,
    input: label.querySelector(':scope > input[type="radio"]'),
  }));
  if (options.length < 2 || options.some((option) => !option.input || !option.id)) throw new Error('lesson: incomplete answer options');
  if (!options.some((option) => option.id === correct)) throw new Error('lesson: the correct answer is not an option');
  const shared = field(explanation, 'feedback')?.textContent ?? '';
  const perOption = new Map();
  const pairs = field(explanation, 'option-feedback');
  for (const term of pairs ? pairs.querySelectorAll(':scope > dt[data-option-id]') : []) {
    const description = term.nextElementSibling;
    if (description?.tagName === 'DD') perOption.set(term.dataset.optionId, description.textContent);
  }

  const actions = element('div', { className: 'lesson-actions' });
  const check = element('button', { type: 'submit', className: 'lesson-check', disabled: true }, TEXT.check);
  const retry = element('button', { type: 'button', className: 'lesson-retry', hidden: true }, TEXT.retry);
  actions.append(check, retry);
  const status = element('div', { className: 'lesson-feedback', tabIndex: -1 });
  status.setAttribute('role', 'status');

  const selected = () => options.find((option) => option.input.checked) ?? null;
  const clearMarks = () => {
    for (const option of options) {
      delete option.label.dataset.result;
      option.label.querySelector(':scope > .lesson-mark')?.remove();
    }
  };
  const mark = (option, result) => {
    option.label.dataset.result = result;
    const sign = element('span', { className: 'lesson-mark' }, result === 'correct' ? '✓' : '×');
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
    const right = choice.id === correct;
    form.dataset.state = 'checked';
    for (const option of options) option.input.disabled = true;
    clearMarks();
    for (const option of options) {
      if (option.id === correct) mark(option, 'correct');
      else if (option === choice) mark(option, 'wrong');
    }
    const lines = [element('p', { className: 'lesson-verdict' }, right ? TEXT.correct : TEXT.wrong)];
    if (perOption.has(choice.id)) lines.push(element('p', {}, perOption.get(choice.id)));
    if (shared) lines.push(element('p', {}, shared));
    status.dataset.result = right ? 'correct' : 'wrong';
    status.replaceChildren(...lines);
    check.hidden = true;
    retry.hidden = false;
    // The check button disappears: focus the result, so it is read out; the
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

  return {
    attach() {
      form.addEventListener('change', onChange);
      form.addEventListener('submit', onSubmit);
      retry.addEventListener('click', onRetry);
      explanation.after(status, actions);
      // The answer is shown through the check flow from now on.
      explanation.hidden = true;
      onChange();
    },
  };
}

export default function init(root) {
  if (initialized.has(root)) return;
  const list = field(root, 'steps');
  if (!list) throw new Error('lesson: missing [data-field="steps"] list');
  const steps = [...list.querySelectorAll(':scope > [data-item]')];
  if (steps.length === 0) throw new Error('lesson: [data-field="steps"] has no [data-item] steps');
  const titles = steps.map((step) => field(step, 'title'));
  if (titles.some((title) => !title)) throw new Error('lesson: a step has no title');

  // Build everything first.
  const questions = [];
  for (const step of steps) {
    const form = field(step, 'question');
    if (form) questions.push(prepareQuestion(form));
  }
  // Not a live region: the new step's title receives focus and is read out.
  const progress = element('p', { className: 'lesson-progress' });
  const nav = element('nav', { className: 'lesson-nav' });
  nav.setAttribute('aria-label', TEXT.navigation);
  const previous = element('button', { type: 'button', className: 'lesson-previous' }, TEXT.previous);
  const next = element('button', { type: 'button', className: 'lesson-next' }, TEXT.next);
  nav.append(previous, next);

  let current = 0;
  const show = (index, { focus }) => {
    current = index;
    steps.forEach((step, i) => {
      step.hidden = i !== index;
    });
    progress.textContent = TEXT.progress(index + 1, steps.length);
    previous.disabled = index === 0;
    next.disabled = index === steps.length - 1;
    if (focus) {
      titles[index].tabIndex = -1;
      titles[index].focus();
    }
  };
  previous.addEventListener('click', () => current > 0 && show(current - 1, { focus: true }));
  next.addEventListener('click', () => current < steps.length - 1 && show(current + 1, { focus: true }));

  // Attach last.
  for (const question of questions) question.attach();
  list.before(progress);
  list.after(nav);
  root.classList.add('lesson-enhanced');
  show(0, { focus: false });
  initialized.add(root);
}
