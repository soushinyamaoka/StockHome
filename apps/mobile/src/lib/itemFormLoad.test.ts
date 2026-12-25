import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { canFillItemForm, itemFormView } from './itemFormLoad';

// 端末に古い値が残っている状態で編集画面を開き、フォームに入る値と表示の移り変わりを調べる
async function openEditForm(fetchItem: () => Promise<{ notificationEnabled: boolean }>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  client.setQueryData(['item', 'a'], { notificationEnabled: true });
  const observer = new QueryObserver(client, {
    queryKey: ['item', 'a'],
    queryFn: fetchItem,
    refetchOnMount: 'always',
  });
  const views: string[] = [];
  let filled: { notificationEnabled: boolean } | null = null;
  const apply = () => {
    const query = observer.getCurrentResult();
    if (!filled && query.data && canFillItemForm(query)) filled = query.data;
    const view = itemFormView(true, filled !== null, query);
    if (views.at(-1) !== view) views.push(view);
  };
  const unsubscribe = observer.subscribe(apply);
  apply();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  await settle();
  return {
    views,
    filled: () => filled,
    retry: async () => {
      await observer.refetch();
      await settle();
    },
    close: () => {
      unsubscribe();
      client.clear();
    },
  };
}

test('端末に古い値が残っていても、取得し直した値だけをフォームに入れる', async () => {
  const form = await openEditForm(async () => ({ notificationEnabled: false }));
  assert.deepEqual(form.filled(), { notificationEnabled: false });
  assert.deepEqual(form.views, ['loading', 'form']);
  form.close();
});

test('取得に失敗したら古い値で編集させず、再試行で開ける', async () => {
  let online = false;
  const form = await openEditForm(async () => {
    if (!online) throw new Error('offline');
    return { notificationEnabled: false };
  });
  assert.equal(form.filled(), null);
  assert.deepEqual(form.views, ['loading', 'error']);
  online = true;
  await form.retry();
  assert.deepEqual(form.filled(), { notificationEnabled: false });
  assert.equal(form.views.at(-1), 'form');
  form.close();
});

test('新規登録は取得を待たずに入力できる', () => {
  assert.equal(itemFormView(false, false, { isFetchedAfterMount: false, isError: false, isPaused: false }), 'form');
});
