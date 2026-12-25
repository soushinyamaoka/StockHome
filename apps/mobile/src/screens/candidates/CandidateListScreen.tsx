import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  RefreshControl,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigation, useRoute } from '@react-navigation/native';
import {
  CANDIDATE_STATUS_LABELS,
  VENDOR_LABELS,
  type CandidateStatus,
  type ExternalVendor,
} from '@stockhome/shared';

import {
  confirmCandidate,
  fetchCandidates,
  ignoreCandidate,
  unconfirmCandidate,
  unignoreCandidate,
} from '../../api/misc';
import { fetchItems } from '../../api/items';
import type { CandidateDto } from '../../api/types';
import { Card } from '../../components/Card';
import { Button } from '../../components/Button';
import { ItemPicker } from '../../components/ItemPicker';
import { StampBadge } from '../../components/StampBadge';
import { TextField } from '../../components/TextField';
import { COLORS, FONTS, RADIUS, SPACING } from '../../theme';
import { effectiveSelection, isUnresolvedCandidateStatus, runBulkIgnore, selectableCandidateIds } from '../../lib/candidateBulkIgnore';

export default function CandidateListScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const linkCandidateId: string | undefined = route.params?.linkCandidateId;
  const linkItemId: string | undefined = route.params?.linkItemId;
  const [includeResolved, setIncludeResolved] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulkRunning, setBulkRunning] = useState(false);
  // 候補ごとに選択中の品目を保持
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [priceInputs, setPriceInputs] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!linkCandidateId || !linkItemId) return;
    setSelections((s) => ({ ...s, [linkCandidateId]: linkItemId }));
    navigation.setParams({ linkCandidateId: undefined, linkItemId: undefined });
  }, [linkCandidateId, linkItemId]);
  const queryClient = useQueryClient();

  const { data, isLoading, refetch, isRefetching } = useQuery({
    queryKey: ['candidates', includeResolved],
    queryFn: () => fetchCandidates(includeResolved),
  });
  const { data: itemsData } = useQuery({ queryKey: ['items'], queryFn: () => fetchItems() });
  const items = itemsData?.items ?? [];

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['candidates'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    queryClient.invalidateQueries({ queryKey: ['stocks'] });
    queryClient.invalidateQueries({ queryKey: ['items'] });
  };

  const confirmMutation = useMutation({
    mutationFn: ({ id, matchedItemId, price }: { id: string; matchedItemId: string; price?: number }) =>
      confirmCandidate(id, matchedItemId, price),
    onSuccess: (result) => {
      invalidate();
      const priceText =
        result.purchase.price != null
          ? `（単価: ¥${result.purchase.price.toLocaleString()}）`
          : '（単価: 未設定）';
      Alert.alert('確定完了', `購入履歴に反映しました${priceText}`);
    },
    onError: (e: any) => {
      // 他の処理で確定・更新済みのことがあるため、最新の内容を読み直す
      invalidate();
      Alert.alert('エラー', e?.response?.data?.message ?? '確定に失敗しました');
    },
  });

  const ignoreMutation = useMutation({
    mutationFn: ignoreCandidate,
    onSuccess: invalidate,
  });

  const unconfirmMutation = useMutation({
    mutationFn: unconfirmCandidate,
    onSuccess: invalidate,
    onError: (e: any) => {
      Alert.alert('エラー', e?.response?.data?.message ?? '取り消しに失敗しました');
    },
  });

  const unignoreMutation = useMutation({
    mutationFn: unignoreCandidate,
    onSuccess: invalidate,
  });

  const isResolved = (status: string) => !isUnresolvedCandidateStatus(status);
  const candidates = data?.candidates ?? [];
  const selectableIds = useMemo(() => selectableCandidateIds(candidates), [candidates]);
  const effectiveIds = effectiveSelection(selected, selectableIds);
  const allSelected = selectableIds.length > 0 && effectiveIds.length === selectableIds.length;

  const toggleSelected = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const startBulkIgnore = () => {
    const ids = effectiveSelection(selected, selectableIds);
    if (ids.length === 0) return;
    Alert.alert('まとめて無視', `選んだ${ids.length}件の候補を無視しますか？\n無視した候補は「処理済みも見る」から1件ずつ取り消せます。`, [
      { text: 'キャンセル', style: 'cancel' },
      { text: '無視する', style: 'destructive', onPress: async () => {
        setBulkRunning(true);
        const result = await runBulkIgnore(ids, ignoreCandidate);
        invalidate();
        setBulkRunning(false);
        setSelected(new Set());
        setSelectMode(false);
        if (result.failed.length > 0) Alert.alert('一部失敗', `${result.succeeded.length}件を無視しました。${result.failed.length}件は無視できませんでした。時間をおいてもう一度お試しください。`);
      } },
    ]);
  };

  const renderItem = ({ item: c }: { item: CandidateDto }) => {
    const statusColor = COLORS.candidate[c.candidateStatus] ?? COLORS.inkFaint;
    const resolved = isResolved(c.candidateStatus);
    const matchedItem = c.matchedItemId ? items.find((i) => i.id === c.matchedItemId) : null;
    const defaultPriceText =
      c.priceReliable && c.detectedPrice != null
        ? String(c.detectedPrice)
        : c.priceLikelyUnitPrice && c.detectedPrice != null
          ? String(c.detectedPrice)
          : '';
    const CardPressable: any = selectMode && !resolved ? TouchableOpacity : View;

    return (
      <Card style={styles.card}>
        <CardPressable activeOpacity={0.75} onPress={() => toggleSelected(c.id)}>
          <View>
        <View style={styles.headerRow}>
          {selectMode && !resolved ? <Ionicons name={selected.has(c.id) ? 'checkbox' : 'square-outline'} size={22} color={selected.has(c.id) ? COLORS.accent : COLORS.inkFaint} /> : null}
          <StampBadge
            label={VENDOR_LABELS[c.vendor as ExternalVendor] ?? c.vendor}
            color={statusColor}
            filled
          />
          <StampBadge
            label={CANDIDATE_STATUS_LABELS[c.candidateStatus as CandidateStatus] ?? c.candidateStatus}
            color={statusColor}
            tilt
          />
          <Text style={styles.date}>{c.mailDate.slice(0, 10)}</Text>
        </View>

        <Text style={styles.itemName}>{c.itemNameRaw || '(商品名不明)'}</Text>
        <Text style={styles.sub}>
          {c.detectedQty != null ? `数量: ${c.detectedQty}` : ''}
          {c.detectedPrice != null ? `　単価: ¥${c.detectedPrice.toLocaleString()}` : ''}
        </Text>
        {c.rawSubject ? (
          <Text style={styles.subject} numberOfLines={1}>
            {c.rawSubject}
          </Text>
        ) : null}
        {c.parseResult ? <Text style={styles.parseResult}>{c.parseResult}</Text> : null}

        {/* 確定/自動確定済み: 購入履歴・在庫への反映状況を見える化 */}
        {c.reflection ? (
          <View style={styles.reflectBox}>
            <Text style={styles.reflectItem}>
              → {c.reflection.matchedItemName}
              {!c.reflection.matchedItemActive ? '（削除済み）' : ''}
            </Text>
            <Text style={styles.reflectSub}>
              {c.reflection.qty}
              {c.reflection.unit ?? ''} を登録
              {c.reflection.countedInInventory
                ? '・在庫反映済み'
                : `・在庫反映待ち（${c.reflection.inventoryEffectiveAt ?? '日付未定'}〜）`}
            </Text>
          </View>
        ) : matchedItem ? (
          <Text style={styles.matched}>→ {matchedItem.itemName}</Text>
        ) : null}

        {resolved && (c.candidateStatus === 'confirmed' || c.candidateStatus === 'auto_confirmed') ? (
          <View style={styles.actions}>
            <Button
              title="確定を取り消す"
              variant="secondary"
              loading={unconfirmMutation.isPending}
              onPress={() =>
                Alert.alert(
                  '取り消し確認',
                  'この候補の確定を取り消しますか？\n紐づく購入履歴も削除され、在庫の積み上げも差し戻されます（完全に元通りにならない場合があります）。',
                  [
                    { text: 'キャンセル', style: 'cancel' },
                    { text: '取り消す', style: 'destructive', onPress: () => unconfirmMutation.mutate(c.id) },
                  ]
                )
              }
            />
          </View>
        ) : null}
        {resolved && c.candidateStatus === 'ignored' ? (
          <View style={styles.actions}>
            <Button
              title="無視を取り消す"
              variant="secondary"
              loading={unignoreMutation.isPending}
              onPress={() =>
                Alert.alert('取り消し確認', 'この候補の無視を取り消しますか？', [
                  { text: 'キャンセル', style: 'cancel' },
                  { text: '取り消す', onPress: () => unignoreMutation.mutate(c.id) },
                ])
              }
            />
          </View>
        ) : null}

        {!resolved && !selectMode ? (
          <View style={styles.actions}>
            <ItemPicker
              label="紐付ける品目"
              items={items}
              value={selections[c.id] ?? null}
              onChange={(itemId) => setSelections((s) => ({ ...s, [c.id]: itemId }))}
            />
            <TextField
              label="1セット（1箱）の単価"
              value={priceInputs[c.id] ?? defaultPriceText}
              onChangeText={(text) => setPriceInputs((s) => ({ ...s, [c.id]: text }))}
              keyboardType="number-pad"
              placeholder="任意（円）"
              helper={
                c.priceReliable
                  ? undefined
                  : c.priceLikelyUnitPrice
                    ? '検出した金額は単価として確定できる見込みです。空欄のまま確定すると自動で反映されます'
                    : c.priceHoldReason
                      ? `${c.priceHoldReason}。品目を選んで空欄のまま確定すると、購入履歴と照合して自動判定を試みます`
                      : undefined
              }
            />
            <View style={styles.buttonRow}>
              <View style={{ flex: 1 }}>
                <Button
                  title="確定する"
                  onPress={() => {
                    const matchedItemId = selections[c.id];
                    if (!matchedItemId) {
                      Alert.alert('入力エラー', '紐付ける品目を選択してください');
                      return;
                    }
                    const priceText = (priceInputs[c.id] ?? defaultPriceText).trim();
                    const price = priceText === '' ? undefined : Number(priceText);
                    if (price !== undefined && (Number.isNaN(price) || price < 0)) {
                      Alert.alert('入力エラー', '単価は0以上の数値で入力してください');
                      return;
                    }
                    confirmMutation.mutate({ id: c.id, matchedItemId, price });
                  }}
                  loading={confirmMutation.isPending}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Button
                  title="無視"
                  variant="secondary"
                  onPress={() =>
                    Alert.alert('無視確認', 'この候補を無視しますか？', [
                      { text: 'キャンセル', style: 'cancel' },
                      { text: '無視する', onPress: () => ignoreMutation.mutate(c.id) },
                    ])
                  }
                />
              </View>
            </View>
            {/* 紐付ける品目がまだ無い場合: 商品名を引き継いで新規登録へ */}
            <TouchableOpacity
              style={styles.newItemLink}
              activeOpacity={0.7}
              onPress={() =>
                navigation.navigate('ItemsTab', {
                  screen: 'ItemForm',
                  params: { prefillName: c.itemNameRaw ?? '', returnToCandidateId: c.id },
                  initial: false,
                })
              }
            >
              <Ionicons name="add-circle-outline" size={16} color={COLORS.indigo} />
              <Text style={styles.newItemText}>新しい消耗品として登録する</Text>
            </TouchableOpacity>
          </View>
        ) : null}
          </View>
        </CardPressable>
      </Card>
    );
  };

  return (
    <View style={styles.container}>
      <View style={styles.toolbar}>
        {selectableIds.length > 0 ? <TouchableOpacity
          style={[styles.filterChip, selectMode && styles.filterChipActive]}
          onPress={() => { if (selectMode) setSelected(new Set()); setSelectMode((value) => !value); }}
          activeOpacity={0.7}
        ><Text style={[styles.filterText, selectMode && styles.filterTextActive]}>{selectMode ? '選択をやめる' : 'まとめて選ぶ'}</Text></TouchableOpacity> : null}
        <TouchableOpacity
          style={[styles.filterChip, includeResolved && styles.filterChipActive]}
          onPress={() => setIncludeResolved((v) => !v)}
          activeOpacity={0.7}
        >
          <Text style={[styles.filterText, includeResolved && styles.filterTextActive]}>
            処理済みも見る
          </Text>
        </TouchableOpacity>
      </View>
      <FlatList
        data={candidates}
        keyExtractor={(c) => c.id}
        renderItem={renderItem}
        contentContainerStyle={{ padding: SPACING.lg, paddingBottom: SPACING.xxl }}
        refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => void refetch()} />}
        ListEmptyComponent={
          <Text style={styles.empty}>
            {isLoading
              ? '読み込み中…'
              : '届いている取込便はありません。\nAmazon・マツキヨの注文メールが届くと、\n自動でここに並びます（6時間ごと）。'}
          </Text>
        }
      />
      {selectMode ? <View style={styles.bulkBar}>
        <TouchableOpacity onPress={() => setSelected(allSelected ? new Set() : new Set(selectableIds))} disabled={bulkRunning}>
          <Text style={styles.bulkSelectText}>{allSelected ? 'すべて外す' : 'すべて選ぶ'}</Text>
        </TouchableOpacity>
        <Button title={`${effectiveIds.length}件を無視`} onPress={startBulkIgnore} disabled={effectiveIds.length === 0} loading={bulkRunning} />
      </View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.paper },
  toolbar: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingHorizontal: SPACING.lg,
    paddingTop: SPACING.md,
  },
  bulkBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md, borderTopWidth: 1, borderTopColor: COLORS.border, backgroundColor: COLORS.paper },
  bulkSelectText: { fontFamily: FONTS.bold, fontSize: 13, color: COLORS.indigo },
  filterChip: {
    borderWidth: 1.5,
    borderColor: COLORS.border,
    borderRadius: RADIUS.pill,
    paddingHorizontal: SPACING.md,
    paddingVertical: 6,
    backgroundColor: COLORS.surface,
  },
  filterChipActive: { borderColor: COLORS.borderInk, backgroundColor: COLORS.paperDeep },
  filterText: { fontFamily: FONTS.medium, fontSize: 12, color: COLORS.inkSub },
  filterTextActive: { fontFamily: FONTS.bold, color: COLORS.ink },
  card: { borderRadius: RADIUS.lg },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
  date: { marginLeft: 'auto', fontFamily: FONTS.medium, fontSize: 12, color: COLORS.inkFaint },
  itemName: { fontFamily: FONTS.bold, fontSize: 15, color: COLORS.ink, marginTop: SPACING.sm },
  sub: { fontFamily: FONTS.medium, fontSize: 13, color: COLORS.inkSub, marginTop: 2 },
  subject: { fontFamily: FONTS.body, fontSize: 11, color: COLORS.inkFaint, marginTop: 2 },
  parseResult: { fontFamily: FONTS.medium, fontSize: 11, color: COLORS.warn, marginTop: 2 },
  matched: { fontFamily: FONTS.bold, fontSize: 13, color: COLORS.ok, marginTop: SPACING.xs },
  reflectBox: {
    marginTop: SPACING.sm,
    backgroundColor: COLORS.okSoft,
    borderRadius: RADIUS.sm,
    borderWidth: 1,
    borderColor: COLORS.ok,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
  },
  reflectItem: { fontFamily: FONTS.bold, fontSize: 13, color: COLORS.ok },
  reflectSub: { fontFamily: FONTS.medium, fontSize: 11.5, color: COLORS.inkSub, marginTop: 1 },
  actions: {
    marginTop: SPACING.md,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    borderStyle: 'dashed',
    paddingTop: SPACING.md,
  },
  buttonRow: { flexDirection: 'row', gap: SPACING.sm },
  newItemLink: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    marginTop: SPACING.md,
  },
  newItemText: {
    fontFamily: FONTS.bold,
    fontSize: 13,
    color: COLORS.indigo,
    textDecorationLine: 'underline',
  },
  empty: {
    fontFamily: FONTS.medium,
    textAlign: 'center',
    color: COLORS.inkFaint,
    marginTop: SPACING.xxl,
    lineHeight: 22,
  },
});
