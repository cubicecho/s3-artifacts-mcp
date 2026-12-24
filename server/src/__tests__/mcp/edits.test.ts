import { describe, expect, it } from 'vitest';
import { applyEdits } from '../../mcp/edits.ts';

describe('applyEdits', () => {
  it('applies edits in order, each to what the ones before it left', () => {
    const edits = [
      { old_str: 'one', new_str: 'two' },
      { old_str: 'two!', new_str: 'three!' },
      { old_str: ' left', new_str: '' },
    ];
    expect(applyEdits('one! left', edits)).toBe('three!');
  });

  it('puts new_str in as it is, `$` patterns included', () => {
    expect(applyEdits('cost: X.', [{ old_str: 'X', new_str: "$& $1 $$ $` $'" }])).toBe("cost: $& $1 $$ $` $'.");
  });

  it('refuses an old_str that is not there, naming the edit', () => {
    const edits = [
      { old_str: 'a', new_str: 'b' },
      { old_str: 'a', new_str: 'c' },
    ];
    expect(() => applyEdits('a', edits)).toThrow(/^Edit 2 of 2: its old_str was not found/);
  });

  it('refuses an old_str found more than once, overlapping ones included', () => {
    expect(() => applyEdits('x y x y x', [{ old_str: 'x', new_str: 'z' }])).toThrow(/^Edit 1 of 1: .* found 3 times/);
    expect(() => applyEdits('aaa', [{ old_str: 'aa', new_str: 'b' }])).toThrow(/found 2 times/);
  });
});
