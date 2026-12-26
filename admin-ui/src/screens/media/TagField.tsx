// The tags of a picture: added with Enter, a comma or the button, removed one by one.
import { Plus, X } from 'lucide-react';
import { useId, useState, type KeyboardEvent } from 'react';

import { FieldLabel } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

const TAG_MAX = 100;

export function TagField({ tags, setTags }: { tags: string[]; setTags: (tags: string[]) => void }) {
  const id = useId();
  const [typed, setTyped] = useState('');
  function add() {
    const tag = typed.trim();
    if (tag !== '' && !tags.includes(tag)) setTags([...tags, tag]);
    setTyped('');
  }
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'Enter' && event.key !== ',') return;
    event.preventDefault();
    add();
  }
  return (
    <div className="grid gap-1.5">
      <FieldLabel htmlFor={id}>Tags</FieldLabel>
      {tags.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {tags.map((tag, at) => (
            <li
              key={`${tag}:${at}`}
              className="bg-accent text-accent-foreground flex items-center rounded-sm pl-2 text-xs"
            >
              {tag}
              <button
                type="button"
                className="grid size-7 cursor-pointer place-items-center pointer-coarse:size-11"
                aria-label={`Remove tag ${tag}`}
                onClick={() => setTags(tags.filter((_, i) => i !== at))}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex gap-2">
        <Input
          id={id}
          placeholder="Add a tag"
          maxLength={TAG_MAX}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={onKey}
        />
        <Button type="button" variant="outline" size="icon" aria-label="Add this tag" onClick={add}>
          <Plus aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
