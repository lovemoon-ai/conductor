import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PinnedMessages } from './PinnedMessages';
import { MessageBubble } from './MessageBubble';
import type { Message } from '@/shared/types';
vi.mock('./MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
const message = { id: 'm1', taskId: 't1', role: 'assistant', content: 'Saved answer' } as Message;
describe('message bookmarks', () => {
  it('opens previews and jumps to the selected message', () => {
    const jump = vi.fn(); const refresh = vi.fn();
    render(<PinnedMessages pins={[message]} loading={false} error={null} onRefresh={refresh} onJump={jump} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pinned messages (1)' }));
    expect(refresh).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: /Saved answer/ }));
    expect(jump).toHaveBeenCalledWith('m1');
    expect(screen.queryByRole('region')).toBeNull();
  });
  it('closes on Escape', () => {
    render(<PinnedMessages pins={[message]} loading={false} error={null} onRefresh={vi.fn()} onJump={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pinned messages (1)' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('region')).toBeNull();
  });
  it('hides an empty chat, appears on its first pin, and resets after the last unpin', () => {
    const props = { loading: false, error: null, onRefresh: vi.fn(), onJump: vi.fn() };
    const view = render(<PinnedMessages {...props} pins={[]} loading />);
    expect(screen.queryByRole('button', { name: /Pinned messages/ })).toBeNull();
    view.rerender(<PinnedMessages {...props} pins={[]} />);
    expect(screen.queryByRole('button', { name: /Pinned messages/ })).toBeNull();
    view.rerender(<PinnedMessages {...props} pins={[message]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pinned messages (1)' }));
    expect(screen.getByRole('region', { name: 'Pinned messages' })).toBeInTheDocument();
    view.rerender(<PinnedMessages {...props} pins={[]} />);
    expect(screen.queryByRole('button', { name: /Pinned messages/ })).toBeNull();
    expect(screen.queryByRole('region')).toBeNull();
    view.rerender(<PinnedMessages {...props} pins={[message]} />);
    expect(screen.getByRole('button', { name: 'Pinned messages (1)' })).toHaveAttribute('aria-expanded', 'false');
  });
  it('offers unpin on a pinned bubble', async () => {
    const toggle = vi.fn();
    render(<MessageBubble message={message} pinned onTogglePin={toggle} />);
    fireEvent.doubleClick(screen.getByRole('button', { expanded: false }));
    fireEvent.click(await screen.findByRole('button', { name: 'Unpin message' }));
    expect(toggle).toHaveBeenCalledWith(message);
  });
});
