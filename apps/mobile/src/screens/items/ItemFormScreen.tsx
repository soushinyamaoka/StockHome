import React, { useEffect, useLayoutEffect, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigation, useRoute } from '@react-navigation/native';
import {
  NOTIFY_TARGET_TYPES,
  NOTIFY_TARGET_TYPE_LABELS,
  DEFAULTS,
  type Alternative,
} from '@stockhome/shared';

import { createCorrection, createItem, fetchItem, fetchPurchases, updateItem } from '../../api/items';
import { fetchUsers } from '../../api/misc';
import { Button } from '../../components/Button';
import { ErrorState } from '../../components/ErrorState';
import { TextField } from '../../components/TextField';
import { Section } from '../../components/Section';
import { ChipSelector } from '../../components/ChipSelector';
import { COLORS, FONTS, RADIUS, SPACING } from '../../theme';
import { itemSavedAlert, parseInitialQty } from '../../lib/itemFormFlow';
import { canFillItemForm, itemFormView } from '../../lib/itemFormLoad';
import {
  DAYS_UNITS,
  DAYS_UNIT_LABELS,
  PROVISIONAL_DAYS_INPUT,
  fromDaysPerUnit,
  toDaysPerUnit,
  type DaysUnit,
} from '../../lib/daysPerUnitInput';

interface AltRow {
  name: string;
  url: string;
  note: string;
}

// 在庫タブの「ペース見直し?」等から別タブ経由で開くと、表示中の画面がparamsだけ差し替えて
// 再利用されることがある。入力値は初回読込時にしか反映しないため、そのままだと前の品目の入力値で
// 別の品目を上書き保存してしまう。対象（品目・取込候補）が変わったら作り直す
export default function ItemFormScreen() {
  const route = useRoute<any>();
  const { itemId, prefillName, returnToCandidateId } = route.params ?? {};
  return <ItemFormContent key={JSON.stringify([itemId, prefillName, returnToCandidateId])} />;
}

function ItemFormContent() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const itemId: string | undefined = route.params?.itemId;
  // 取込候補の「新規品目として登録」から渡される品名（新規作成時のみ初期値に使う）
  const prefillName: string | undefined = route.params?.prefillName;
  const returnToCandidateId: string | undefined = route.params?.returnToCandidateId;
  const isEdit = !!itemId;
  const queryClient = useQueryClient();

  const itemQuery = useQuery({
    queryKey: ['item', itemId],
    queryFn: () => fetchItem(itemId!),
    enabled: isEdit,
    // 端末に残っている値では編集を始めず、開くたびに取得し直す（itemFormLoad.ts）
    refetchOnMount: 'always',
  });
  const itemData = itemQuery.data;
  const canFill = canFillItemForm(itemQuery);
  const { data: usersData } = useQuery({ queryKey: ['users'], queryFn: fetchUsers });
  // 消費ペースの実績提案（編集時のみ。購入履歴から算出）
  const { data: purchasesData } = useQuery({
    queryKey: ['purchases', itemId],
    queryFn: () => fetchPurchases(itemId!),
    enabled: isEdit,
  });
  const suggestion = purchasesData?.suggestedDaysPerUnit ?? null;

  const [itemName, setItemName] = useState(!isEdit && prefillName ? prefillName : '');
  const [category, setCategory] = useState('');
  const [unit, setUnit] = useState('');
  const [defaultPurchaseQty, setDefaultPurchaseQty] = useState('1');
  const [initialQty, setInitialQty] = useState('');
  const [daysAmount, setDaysAmount] = useState('');
  const [daysUnit, setDaysUnit] = useState<DaysUnit>('day');
  const [daysProvisional, setDaysProvisional] = useState(false);
  const [leadDays, setLeadDays] = useState('0');
  const [safetyDays, setSafetyDays] = useState('0');
  const [thresholdQty, setThresholdQty] = useState('');
  const [purchaseUrl, setPurchaseUrl] = useState('');
  const [itemMemo, setItemMemo] = useState('');
  const [notifyTargetType, setNotifyTargetType] = useState<string | null>('all');
  const [notifyTargetUserId, setNotifyTargetUserId] = useState<string | null>(null);
  const [notificationEnabled, setNotificationEnabled] = useState(true);
  const [isInventoryUnknown, setIsInventoryUnknown] = useState(false);
  const [alternatives, setAlternatives] = useState<AltRow[]>([]);
  const [loaded, setLoaded] = useState(false);

  useLayoutEffect(() => {
    navigation.setOptions({ title: isEdit ? '消耗品編集' : '消耗品登録' });
  }, [navigation, isEdit]);

  // 編集時: 既存値をフォームに反映
  useEffect(() => {
    const item = itemData?.item;
    if (!item || loaded || !canFill) return;
    setItemName(item.itemName);
    setCategory(item.category ?? '');
    setUnit(item.unit ?? '');
    setDefaultPurchaseQty(String(item.defaultPurchaseQty));
    const daysInput = fromDaysPerUnit(item.daysPerUnit);
    setDaysAmount(daysInput.amount);
    setDaysUnit(daysInput.unit);
    setLeadDays(String(item.leadDays));
    setSafetyDays(String(item.safetyDays));
    setThresholdQty(item.lowStockThresholdQty != null ? String(item.lowStockThresholdQty) : '');
    setPurchaseUrl(item.purchaseUrl ?? '');
    setItemMemo(item.itemMemo ?? '');
    setNotifyTargetType(item.notifyTargetType);
    setNotifyTargetUserId(item.notifyTargetUserId);
    setNotificationEnabled(item.notificationEnabled);
    setIsInventoryUnknown(item.isInventoryUnknown);
    setAlternatives(
      (item.alternatives ?? []).map((a: Alternative) => ({
        name: a.name,
        url: a.url ?? '',
        note: a.note ?? '',
      }))
    );
    setLoaded(true);
  }, [itemData, loaded, canFill]);

  const mutation = useMutation({
    mutationFn: async (input: any) => {
      if (isEdit) return { ...(await updateItem(itemId!, input)), initialQtySaved: false, initialQtyFailed: false };
      const { item } = await createItem(input);
      const parsedQty = parseInitialQty(initialQty);
      let initialQtySaved = false;
      let initialQtyFailed = false;
      if (parsedQty.kind === 'value') {
        try {
          await createCorrection({ itemId: item.id, correctedQty: parsedQty.value, correctionReason: 'counted_actual_stock', note: '登録時の手元の数' });
          initialQtySaved = true;
        } catch {
          initialQtyFailed = true;
        }
      }
      return { item, initialQtySaved, initialQtyFailed };
    },
    onSuccess: ({ item, initialQtySaved, initialQtyFailed }) => {
      queryClient.invalidateQueries({ queryKey: ['items'] });
      queryClient.invalidateQueries({ queryKey: ['stocks'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      if (itemId) queryClient.invalidateQueries({ queryKey: ['item', itemId] });
      if (initialQtySaved) queryClient.invalidateQueries({ queryKey: ['corrections', item.id] });
      const alert = itemSavedAlert({ isEdit, itemName: itemName.trim(), returnToCandidate: !isEdit && !!returnToCandidateId, initialQtySaved, initialQtyFailed });
      Alert.alert(alert.title, alert.message, [
        { text: 'OK', onPress: () => {
          if (!isEdit && returnToCandidateId) {
            navigation.navigate('CandidatesTab', { screen: 'CandidateList', params: { linkCandidateId: returnToCandidateId, linkItemId: item.id } });
            navigation.reset({ index: 0, routes: [{ name: 'ItemList' }] });
          } else {
            navigation.goBack();
          }
        } },
      ]);
    },
    onError: (e: any) => {
      const errors = e?.response?.data?.errors?.fieldErrors;
      const detail = errors
        ? Object.values(errors).flat().join('\n')
        : e?.response?.data?.message ?? '保存に失敗しました';
      Alert.alert('エラー', detail);
    },
  });

  const submit = () => {
    if (!itemName.trim()) {
      Alert.alert('入力エラー', '品名を入力してください');
      return;
    }
    const days = toDaysPerUnit(daysAmount, daysUnit);
    if (days === null) {
      Alert.alert('入力エラー', '1単位あたり消費日数は正の数で入力してください');
      return;
    }
    const parsedInitialQty = !isEdit ? parseInitialQty(initialQty) : { kind: 'empty' as const };
    if (parsedInitialQty.kind === 'invalid') {
      Alert.alert('入力エラー', 'いま手元にある数は0以上の数値で入力してください');
      return;
    }
    mutation.mutate({
      itemName: itemName.trim(),
      category,
      unit,
      defaultPurchaseQty: Number(defaultPurchaseQty) || 1,
      daysPerUnit: days,
      leadDays: Number(leadDays) || 0,
      safetyDays: Number(safetyDays) || 0,
      lowStockThresholdQty: thresholdQty === '' ? undefined : Number(thresholdQty),
      purchaseUrl,
      alternatives: alternatives
        .filter((a) => a.name.trim())
        .map((a) => ({ name: a.name.trim(), url: a.url || undefined, note: a.note || undefined })),
      itemMemo,
      notifyTargetType: notifyTargetType ?? 'all',
      notifyTargetUserId: notifyTargetType === 'specific_user' ? notifyTargetUserId ?? '' : '',
      notificationEnabled,
      isInventoryUnknown,
    });
  };

  const updateAlt = (index: number, field: keyof AltRow, value: string) => {
    setAlternatives((rows) => rows.map((r, i) => (i === index ? { ...r, [field]: value } : r)));
  };

  const view = itemFormView(isEdit, loaded, itemQuery);
  if (view !== 'form') {
    return (
      <View style={[styles.container, { padding: SPACING.lg }]}>
        {view === 'error' ? (
          <ErrorState onRetry={() => void itemQuery.refetch()} />
        ) : (
          <Text style={styles.loadingText}>読み込み中…</Text>
        )}
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        style={styles.container}
        contentContainerStyle={{ padding: SPACING.lg, paddingBottom: SPACING.xxl * 2 }}
      >
        <Section title="基本情報">
          <TextField label="品名 *" value={itemName} onChangeText={setItemName} />
          <TextField label="カテゴリ" value={category} onChangeText={setCategory} placeholder="例: 日用品" />
          <TextField label="単位" value={unit} onChangeText={setUnit} placeholder="例: 箱、本、袋" />
          <TextField
            label="標準購入数"
            value={defaultPurchaseQty}
            onChangeText={setDefaultPurchaseQty}
            keyboardType="decimal-pad"
            helper="1回の購入で買う数（Gmail取込のセット数換算にも使用）"
          />
          {!isEdit ? (
            <TextField
              label={`いま手元にある数（${unit.trim() || '個'}）`}
              value={initialQty}
              onChangeText={setInitialQty}
              keyboardType="decimal-pad"
              placeholder="空欄可"
              helper="入れると今日から在庫の予測が始まります。空欄なら最初の購入記録から"
            />
          ) : null}
          <TextField
            label={`1${unit.trim() || '単位'}を使い切るまで *`}
            value={daysAmount}
            onChangeText={(value) => {
              setDaysAmount(value);
              setDaysProvisional(false);
            }}
            keyboardType="decimal-pad"
            placeholder="例: 2"
          />
          <ChipSelector
            options={DAYS_UNITS.map((value) => ({ value, label: DAYS_UNIT_LABELS[value] }))}
            value={daysUnit}
            onChange={(value) => {
              if (value === null) return;
              setDaysUnit(value as DaysUnit);
              setDaysProvisional(false);
            }}
          />
          <Text style={styles.daysHelper}>
            {daysProvisional
              ? '仮の値（1か月）で登録します。購入を重ねると実績からペースを提案します'
              : daysUnit !== 'day' && toDaysPerUnit(daysAmount, daysUnit) !== null
                ? `= 約${Number(toDaysPerUnit(daysAmount, daysUnit)!.toFixed(1))}日`
                : '例: 1箱を2週間で使うなら「2」「週」'}
          </Text>
          {!isEdit ? (
            <Button
              title="わからない（仮に1か月）"
              variant="outline"
              small
              onPress={() => {
                setDaysAmount(PROVISIONAL_DAYS_INPUT.amount);
                setDaysUnit(PROVISIONAL_DAYS_INPUT.unit);
                setDaysProvisional(true);
              }}
            />
          ) : null}
          {suggestion ? (
            <TouchableOpacity
              style={styles.suggestionRow}
              activeOpacity={0.7}
              onPress={() => {
                const daysInput = fromDaysPerUnit(suggestion.value);
                setDaysAmount(daysInput.amount);
                setDaysUnit(daysInput.unit);
                setDaysProvisional(false);
              }}
            >
              <Ionicons name="sparkles-outline" size={14} color={COLORS.indigo} />
              <Text style={styles.suggestionText}>
                実績では約{suggestion.value}日（直近購入間隔{suggestion.sampleCount}件から算出）
              </Text>
              <Text style={styles.suggestionAction}>採用</Text>
            </TouchableOpacity>
          ) : null}
        </Section>

        <Section title="通知設定">
          <TextField
            label="通知何日前"
            value={leadDays}
            onChangeText={setLeadDays}
            keyboardType="number-pad"
          />
          <TextField
            label="安全日数"
            value={safetyDays}
            onChangeText={setSafetyDays}
            keyboardType="number-pad"
            helper="残日数が（通知何日前＋安全日数）以下になると通知"
          />
          <TextField
            label="在庫数しきい値"
            value={thresholdQty}
            onChangeText={setThresholdQty}
            keyboardType="decimal-pad"
            placeholder="空欄可"
            helper="残数がこの値以下になると通知"
          />
          <ChipSelector
            label="通知先"
            options={NOTIFY_TARGET_TYPES.map((t) => ({
              value: t,
              label: NOTIFY_TARGET_TYPE_LABELS[t],
            }))}
            value={notifyTargetType}
            onChange={setNotifyTargetType}
          />
          {notifyTargetType === 'specific_user' ? (
            <ChipSelector
              label="通知先ユーザー"
              options={(usersData?.users ?? []).map((u) => ({ value: u.id, label: u.name }))}
              value={notifyTargetUserId}
              onChange={setNotifyTargetUserId}
            />
          ) : null}
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>通知を有効にする</Text>
            <Switch
              value={notificationEnabled}
              onValueChange={setNotificationEnabled}
              trackColor={{ true: COLORS.warnSoft, false: COLORS.paperDeep }}
              thumbColor={notificationEnabled ? COLORS.warn : COLORS.inkFaint}
            />
          </View>
          <View style={styles.switchRow}>
            <Text style={styles.switchLabel}>在庫不明（アラート対象外にする）</Text>
            <Switch
              value={isInventoryUnknown}
              onValueChange={setIsInventoryUnknown}
              trackColor={{ true: COLORS.warnSoft, false: COLORS.paperDeep }}
              thumbColor={isInventoryUnknown ? COLORS.warn : COLORS.inkFaint}
            />
          </View>
        </Section>

        <Section title="購入先">
          <TextField
            label="購入先URL"
            value={purchaseUrl}
            onChangeText={setPurchaseUrl}
            autoCapitalize="none"
            placeholder="https://..."
          />
          <Text style={styles.altTitle}>代替購入候補（最大{DEFAULTS.MAX_ALTERNATIVES}件）</Text>
          {alternatives.map((alt, i) => (
            <View key={i} style={styles.altRow}>
              <View style={styles.altHeader}>
                <Text style={styles.altIndex}>代替 {i + 1}</Text>
                <TouchableOpacity onPress={() => setAlternatives((rows) => rows.filter((_, j) => j !== i))}>
                  <Ionicons name="close-circle" size={20} color={COLORS.accentDeep} />
                </TouchableOpacity>
              </View>
              <TextField placeholder="名前 *" value={alt.name} onChangeText={(v) => updateAlt(i, 'name', v)} />
              <TextField
                placeholder="URL（任意）"
                value={alt.url}
                onChangeText={(v) => updateAlt(i, 'url', v)}
                autoCapitalize="none"
              />
              <TextField placeholder="メモ（任意）" value={alt.note} onChangeText={(v) => updateAlt(i, 'note', v)} />
            </View>
          ))}
          {alternatives.length < DEFAULTS.MAX_ALTERNATIVES ? (
            <Button
              title="代替候補を追加"
              variant="outline"
              icon={<Ionicons name="add" size={16} color={COLORS.ink} />}
              onPress={() => setAlternatives((rows) => [...rows, { name: '', url: '', note: '' }])}
            />
          ) : null}
        </Section>

        <Section title="メモ">
          <TextField
            value={itemMemo}
            onChangeText={setItemMemo}
            multiline
            placeholder="こだわり・買う時の注意・家族への伝達事項など"
            maxLength={DEFAULTS.MAX_ITEM_MEMO_LENGTH}
          />
        </Section>

        <Button title={isEdit ? '更新する' : '登録する'} onPress={submit} loading={mutation.isPending} />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.paper },
  loadingText: { fontFamily: FONTS.body, fontSize: 14, color: COLORS.inkFaint, textAlign: 'center' },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: SPACING.sm,
  },
  switchLabel: { fontFamily: FONTS.medium, fontSize: 14, color: COLORS.ink, flex: 1 },
  altTitle: { fontFamily: FONTS.bold, fontSize: 13, color: COLORS.inkSub, marginBottom: SPACING.sm },
  altRow: {
    backgroundColor: COLORS.surface,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SPACING.md,
    marginBottom: SPACING.md,
  },
  altHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: SPACING.sm,
  },
  altIndex: { fontFamily: FONTS.bold, fontSize: 12, color: COLORS.inkSub },
  suggestionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: COLORS.indigoSoft,
    borderRadius: RADIUS.sm,
    paddingVertical: SPACING.xs + 2,
    paddingHorizontal: SPACING.sm,
    marginTop: -SPACING.sm,
    marginBottom: SPACING.md,
  },
  suggestionText: { flex: 1, fontFamily: FONTS.medium, fontSize: 12, color: COLORS.indigo },
  daysHelper: { fontFamily: FONTS.body, color: COLORS.inkFaint, marginTop: -SPACING.sm, marginBottom: SPACING.md, fontSize: 12 },
  suggestionAction: { fontFamily: FONTS.bold, fontSize: 12, color: COLORS.indigo, textDecorationLine: 'underline' },
});
