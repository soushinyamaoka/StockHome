export interface ItemFormQueryState {
  isFetchedAfterMount: boolean;
  isError: boolean;
  isPaused: boolean;
}

// 品目編集のフォームに値を入れてよいか。端末に残っている古い値で埋めると、直前に変えた
// 通知設定や家族の変更を、保存時に古い値へ戻してしまう。画面を開いてから取得した値だけを使う
export function canFillItemForm(query: ItemFormQueryState): boolean {
  return query.isFetchedAfterMount && !query.isError;
}

// 編集画面の表示状態。最新の値が入るまで入力欄と保存ボタンを出さない
export function itemFormView(
  isEdit: boolean,
  filled: boolean,
  query: ItemFormQueryState
): 'form' | 'loading' | 'error' {
  if (!isEdit || filled) return 'form';
  return query.isError || query.isPaused ? 'error' : 'loading';
}
