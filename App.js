import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import {
  View, Text, Pressable, FlatList, Modal, TextInput, ScrollView, StyleSheet, Platform, Image,
  useColorScheme, useWindowDimensions, KeyboardAvoidingView,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import AsyncStorage from '@react-native-async-storage/async-storage';
import DateTimePicker from '@react-native-community/datetimepicker';
import * as Notifications from 'expo-notifications';

const STORAGE_KEY = 'planer-dnia-v1';
const CHANNEL = 'reminders';
const HORIZON_DAYS = 14;   // na ile dni do przodu planujemy powiadomienia
const MAX_SCHEDULED = 60;  // limit systemowy powiadomień (iOS: 64)
const STRIP_BEFORE = 90;   // ile dni wstecz można przewinąć w pasku dat
const STRIP_TOTAL = 540;   // łączna długość paska dat

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false,
  }),
});

/* ---------- motywy ---------- */
const LIGHT = {
  bg: '#f3f5f7', surface: '#ffffff', fg: '#14202b', muted: '#68788a', line: '#e1e6eb',
  accent: '#1d5fd1', accentFg: '#ffffff', accentSoft: '#e6eefc',
  high: '#d6403a', highSoft: '#fbe9e8', mid: '#c77a08', midSoft: '#fbf0dc', low: '#2c8a5b', lowSoft: '#e2f3ea',
};
const DARK = {
  bg: '#0e141b', surface: '#17202a', fg: '#e8eef4', muted: '#8fa0b2', line: '#26323f',
  accent: '#6b9cf5', accentFg: '#0b1220', accentSoft: '#1b2a45',
  high: '#f0716b', highSoft: '#3a1f20', mid: '#e6a23c', midSoft: '#3a2d14', low: '#5fc08a', lowSoft: '#16301f',
};
const PRIO = {
  high: { label: 'Ważne', key: 'high', soft: 'highSoft', order: 0 },
  mid: { label: 'Średni', key: 'mid', soft: 'midSoft', order: 1 },
  low: { label: 'Niski', key: 'low', soft: 'lowSoft', order: 2 },
};
const PRIO_OPTS = Object.values(PRIO).map((p) => ({ key: p.key, label: p.label, color: p.key, soft: p.soft }));
const REPEAT_OPTS = [{ key: 'none', label: 'Nie' }, { key: 'daily', label: 'Codziennie' }, { key: 'weekly', label: 'Co tydzień' }];
const LEAD_OPTS = [{ key: 0, label: 'O czasie' }, { key: 10, label: '10 min' }, { key: 30, label: '30 min' }, { key: 60, label: '1 godz.' }];
const FILTERS = [{ key: 'all', label: 'Wszystkie' }, { key: 'todo', label: 'Do zrobienia' }, { key: 'high', label: 'Ważne' }];

/* ---------- daty ---------- */
const pad = (n) => (n < 10 ? '0' : '') + n;
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseDate(s); d.setDate(d.getDate() + n); return isoDate(d); };
const dueAt = (t, day) => { const [h, m] = t.time.split(':').map(Number); const d = parseDate(day || t.date); d.setHours(h, m, 0, 0); return d; };
const timeStr = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const diffDays = (a, b) => Math.round((parseDate(a) - parseDate(b)) / 86400000);
const WD = ['Nd', 'Pn', 'Wt', 'Śr', 'Cz', 'Pt', 'Sb'];
const WD_LONG = ['Niedziela', 'Poniedziałek', 'Wtorek', 'Środa', 'Czwartek', 'Piątek', 'Sobota'];
const MONTHS = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'];
const longDate = (s) => { const d = parseDate(s); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`; };

/* ---------- logika zadań (w tym powtarzalnych) ---------- */
const normalize = (t) => ({ note: '', lead: 0, repeat: 'none', doneDates: [], ...t });
const occursOn = (t, d) => {
  if (t.repeat === 'none') return t.date === d;
  const n = diffDays(d, t.date);
  if (n < 0) return false;
  return t.repeat === 'daily' ? true : n % 7 === 0;
};
const isDone = (t, d) => (t.repeat === 'none' ? t.done : t.doneDates.includes(d));
const isOverdue = (t, today) => t.repeat === 'none' && !t.done && t.date < today;

/* ---------- powiadomienia ---------- */
async function ensurePermission() {
  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(CHANNEL, {
        name: 'Przypomnienia o zadaniach',
        importance: Notifications.AndroidImportance.HIGH,
      });
    }
    const cur = await Notifications.getPermissionsAsync();
    if (cur.granted) return true;
    const req = await Notifications.requestPermissionsAsync();
    return !!req.granted;
  } catch (e) { return false; }
}

// Przelicza wszystkie przypomnienia od zera: proste i odporne na błędy.
async function syncReminders(list) {
  try { await Notifications.cancelAllScheduledNotificationsAsync(); } catch (e) {}
  const now = Date.now();
  const today = isoDate(new Date());
  const items = [];
  const add = (t, day) => {
    const when = dueAt(t, day).getTime() - t.lead * 60000;
    if (when > now) items.push({ t, when });
  };
  list.forEach((t) => {
    if (!t.notify) return;
    if (t.repeat === 'none') { if (!t.done) add(t, t.date); return; }
    for (let i = 0; i <= HORIZON_DAYS; i++) {
      const d = addDays(today, i);
      if (occursOn(t, d) && !isDone(t, d)) add(t, d);
    }
  });
  items.sort((a, b) => a.when - b.when);
  const batch = items.slice(0, MAX_SCHEDULED);
  if (!batch.length || !(await ensurePermission())) return;
  for (const { t, when } of batch) {
    try {
      await Notifications.scheduleNotificationAsync({
        content: {
          title: 'Planer Dnia',
          body: t.lead ? `Za ${t.lead} min (${t.time}): ${t.title}` : `${t.time}  ${t.title}`,
        },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: new Date(when), channelId: CHANNEL },
      });
    } catch (e) {}
  }
}

const SEED = () => {
  const t = isoDate(new Date());
  return [
    { id: '1', title: 'Kolokwium z Baz Danych', note: 'Sale 2.14, wziąć indeks', date: t, time: '10:00', prio: 'high', notify: false, done: false, lead: 30 },
    { id: '2', title: 'Lab. z architektury', date: t, time: '12:30', prio: 'mid', notify: false, done: false },
    { id: '3', title: 'Zakupy', date: t, time: '15:00', prio: 'low', notify: false, done: false },
    { id: '4', title: 'Powtórka algorytmów', date: t, time: '18:00', prio: 'low', notify: false, done: true },
    { id: '5', title: 'Szklanka wody i krótki spacer', date: t, time: '16:30', prio: 'low', notify: false, done: false, repeat: 'daily' },
  ].map(normalize);
};

/* ---------- aplikacja ---------- */
export default function App() {
  const scheme = useColorScheme();
  const c = scheme === 'dark' ? DARK : LIGHT;
  const s = useMemo(() => makeStyles(c), [scheme]);

  const today = isoDate(new Date());
  const [tasks, setTasks] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [sel, setSel] = useState(today);
  const [filter, setFilter] = useState('all');
  const [form, setForm] = useState(null); // null | { task }
  const tasksRef = useRef([]);
  const syncChain = useRef(Promise.resolve());
  const { width } = useWindowDimensions();
  const itemW = (width - 32) / 7;
  const stripRef = useRef(null);
  const stripDays = useMemo(() => Array.from({ length: STRIP_TOTAL }, (_, i) => addDays(today, i - STRIP_BEFORE)), [today]);
  const stripIndex = (day) => diffDays(day, today) + STRIP_BEFORE;
  useEffect(() => {
    const i = stripIndex(sel);
    if (i >= 0 && i < STRIP_TOTAL && stripRef.current) {
      try { stripRef.current.scrollToIndex({ index: i, viewPosition: 0.5, animated: true }); } catch (e) {}
    }
  }, [sel]);

  const sync = useCallback((list) => {
    syncChain.current = syncChain.current.then(() => syncReminders(list)).catch(() => {});
  }, []);

  useEffect(() => {
    (async () => {
      let data = null;
      try { const raw = await AsyncStorage.getItem(STORAGE_KEY); if (raw) data = JSON.parse(raw); } catch (e) {}
      const list = (Array.isArray(data) ? data : SEED()).map(normalize);
      tasksRef.current = list; setTasks(list); setLoaded(true);
      sync(list);
    })();
  }, [sync]);

  const commit = useCallback((next) => {
    tasksRef.current = next; setTasks(next);
    AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next)).catch(() => {});
    sync(next);
  }, [sync]);

  const toggle = (task) => {
    commit(tasksRef.current.map((t) => {
      if (t.id !== task.id) return t;
      if (t.repeat === 'none') return { ...t, done: !t.done };
      const has = t.doneDates.includes(sel);
      return { ...t, doneDates: has ? t.doneDates.filter((x) => x !== sel) : [...t.doneDates, sel] };
    }));
  };
  const saveTask = (data, existing) => {
    const next = existing
      ? tasksRef.current.map((t) => (t.id === existing.id ? { ...t, ...data } : t))
      : [...tasksRef.current, normalize({ id: String(Date.now()), done: false, ...data })];
    commit(next); setSel(data.date); setForm(null);
  };
  const removeTask = (task) => { commit(tasksRef.current.filter((t) => t.id !== task.id)); setForm(null); };
  const moveOverdue = () => {
    commit(tasksRef.current.map((t) => (isOverdue(t, today) ? { ...t, date: today } : t)));
    setSel(today);
  };

  const overdueCount = tasks.filter((t) => isOverdue(t, today)).length;
  const dayAll = tasks.filter((t) => occursOn(t, sel)).sort((a, b) =>
    a.time < b.time ? -1 : a.time > b.time ? 1 : PRIO[a.prio].order - PRIO[b.prio].order);
  const doneCount = dayAll.filter((t) => isDone(t, sel)).length;
  const list = dayAll.filter((t) => (filter === 'todo' ? !isDone(t, sel) : filter === 'high' ? t.prio === 'high' : true));

  const d = parseDate(sel);
  const title = sel === today ? 'Dziś' : sel === addDays(today, 1) ? 'Jutro' : sel === addDays(today, -1) ? 'Wczoraj' : WD_LONG[d.getDay()];

  return (
    <SafeAreaProvider>
      <SafeAreaView style={s.root} edges={['top', 'left', 'right', 'bottom']}>
        <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
        <View style={s.header}>
          <View style={s.topRow}>
            <View style={s.brandRow}>
              <Image source={require('./assets/logo.png')} style={s.logo} accessibilityLabel="Logo Planer Dnia" />
              <Text style={s.brand}>PLANER DNIA</Text>
            </View>
            {sel !== today && (
              <Pressable style={s.todayBtn} onPress={() => setSel(today)} accessibilityRole="button">
                <Text style={s.todayTxt}>Dziś</Text>
              </Pressable>
            )}
          </View>
          <View style={s.nav}>
            <Pressable style={s.arrow} onPress={() => setSel(addDays(sel, -1))} accessibilityLabel="Poprzedni dzień">
              <Text style={s.arrowTxt}>‹</Text>
            </Pressable>
            <View style={{ flex: 1, alignItems: 'center' }}>
              <Text style={s.h1}>{title}</Text>
              <Text style={s.sub}>{longDate(sel)}</Text>
            </View>
            <Pressable style={s.arrow} onPress={() => setSel(addDays(sel, 1))} accessibilityLabel="Następny dzień">
              <Text style={s.arrowTxt}>›</Text>
            </Pressable>
          </View>
          <FlatList
            ref={stripRef}
            horizontal
            data={stripDays}
            extraData={[tasks, sel]}
            keyExtractor={(day) => day}
            showsHorizontalScrollIndicator={false}
            snapToInterval={itemW}
            decelerationRate="fast"
            getItemLayout={(_, index) => ({ length: itemW, offset: itemW * index, index })}
            initialScrollIndex={Math.max(0, Math.min(STRIP_TOTAL - 1, stripIndex(sel) - 3))}
            style={s.week}
            renderItem={({ item: day }) => {
              const dd = parseDate(day); const on = day === sel; const has = tasks.some((t) => occursOn(t, day));
              return (
                <Pressable style={[s.wd, { width: itemW }, on && s.wdSel]} onPress={() => setSel(day)}
                  accessibilityRole="button" accessibilityLabel={`${WD_LONG[dd.getDay()]}, ${longDate(day)}`}>
                  <Text style={[s.wdName, on && s.wdSelTxt]}>{dd.getDate() === 1 ? MONTHS[dd.getMonth()].slice(0, 3).toUpperCase() : WD[dd.getDay()].toUpperCase()}</Text>
                  <Text style={[s.wdNum, day === today && !on && { color: c.accent }, on && s.wdSelTxt]}>{dd.getDate()}</Text>
                  <View style={[s.dot, has && { backgroundColor: on ? c.accentFg : c.muted }]} />
                </Pressable>
              );
            }}
          />
          <View style={s.progress}>
            <Text style={s.progTxt}>{dayAll.length ? `${doneCount} z ${dayAll.length} wykonane` : 'Brak zadań'}</Text>
            <View style={s.bar}><View style={[s.barFill, { width: `${dayAll.length ? (doneCount / dayAll.length) * 100 : 0}%` }]} /></View>
          </View>
          <View style={s.chips}>
            {FILTERS.map((f) => {
              const on = filter === f.key;
              return (
                <Pressable key={f.key} onPress={() => setFilter(f.key)} accessibilityRole="button" accessibilityState={{ selected: on }}
                  style={[s.chip, on && { backgroundColor: c.accentSoft, borderColor: c.accent }]}>
                  <Text style={[s.chipTxt, on && { color: c.accent }]}>{f.label}</Text>
                </Pressable>
              );
            })}
          </View>
          {overdueCount > 0 && sel === today && (
            <View style={s.overdue}>
              <Text style={s.overdueTxt}>Zaległe zadania: {overdueCount}</Text>
              <Pressable onPress={moveOverdue} style={s.overdueBtn} accessibilityRole="button">
                <Text style={s.overdueBtnTxt}>Przenieś na dziś</Text>
              </Pressable>
            </View>
          )}
        </View>

        <FlatList
          data={list}
          keyExtractor={(t) => t.id}
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 12, gap: 8, flexGrow: 1 }}
          ListEmptyComponent={loaded ? (
            <View style={s.empty}>
              <Text style={s.emptyH}>{dayAll.length ? 'Nic w tym filtrze' : 'Wolny dzień'}</Text>
              <Text style={s.emptyP}>{dayAll.length ? 'Zmień filtr, żeby zobaczyć pozostałe zadania.' : 'Dodaj pierwsze zadanie przyciskiem poniżej.'}</Text>
            </View>
          ) : null}
          renderItem={({ item }) => {
            const p = PRIO[item.prio];
            const done = isDone(item, sel);
            const late = !done && sel === today && dueAt(item, sel).getTime() < Date.now();
            return (
              <View style={s.task}>
                <Pressable style={s.chk} onPress={() => toggle(item)} accessibilityRole="checkbox"
                  accessibilityState={{ checked: done }} accessibilityLabel="Oznacz jako wykonane">
                  <View style={[s.box, done && { backgroundColor: c.low, borderColor: c.low }]}>
                    {done && <Text style={s.tick}>✓</Text>}
                  </View>
                </Pressable>
                <Pressable style={s.taskBody} onPress={() => setForm({ task: item })}>
                  <Text style={[s.taskName, done && s.taskDone]}>{item.title}</Text>
                  <Text style={[s.taskMeta, late && { color: c.high, fontWeight: '600' }]}>
                    {item.time}{item.repeat !== 'none' ? '  ·  ↻' : ''}{item.notify ? '  ·  🔔' : ''}
                  </Text>
                  {!!item.note && <Text style={s.taskNote} numberOfLines={1}>{item.note}</Text>}
                </Pressable>
                <View style={[s.pill, { backgroundColor: c[p.soft] }]}>
                  <Text style={[s.pillTxt, { color: c[p.key] }]}>{p.label}</Text>
                </View>
              </View>
            );
          }}
        />

        <View style={s.dock}>
          <Pressable style={s.add} onPress={() => setForm({ task: null })} accessibilityRole="button">
            <Text style={s.addTxt}>+ Dodaj zadanie</Text>
          </Pressable>
        </View>

        <Modal visible={!!form} animationType="slide" onRequestClose={() => setForm(null)}>
          {form && (
            <TaskForm key={form.task ? form.task.id : 'new'} task={form.task} defaultDate={sel} c={c} s={s}
              onCancel={() => setForm(null)} onSave={saveTask} onDelete={removeTask} />
          )}
        </Modal>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

/* ---------- przełącznik segmentowy ---------- */
function Seg({ options, value, onChange, c, s }) {
  return (
    <View style={{ flexDirection: 'row', gap: 8 }}>
      {options.map((o) => {
        const on = value === o.key;
        const col = o.color ? c[o.color] : c.accent;
        const soft = o.soft ? c[o.soft] : c.accentSoft;
        return (
          <Pressable key={String(o.key)} onPress={() => onChange(o.key)} accessibilityRole="radio" accessibilityState={{ selected: on }}
            style={[s.seg, on && { backgroundColor: soft, borderColor: col }]}>
            <Text style={[s.segTxt, on && { color: col }]} numberOfLines={1}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/* ---------- natywne pola daty i godziny w przeglądarce ---------- */
function webInput(type, value, onChange, c) {
  return React.createElement('input', {
    type, value,
    onChange: (e) => onChange(e.target.value),
    style: {
      height: 48, width: '100%', boxSizing: 'border-box', borderRadius: 12, border: `1px solid ${c.line}`,
      background: c.surface, color: c.fg, padding: '0 14px', fontSize: 15, fontFamily: 'inherit',
      colorScheme: c === DARK ? 'dark' : 'light',
    },
  });
}

/* ---------- formularz ---------- */
function TaskForm({ task, defaultDate, c, s, onCancel, onSave, onDelete }) {
  const initTime = () => {
    if (task) return task.time;
    const n = new Date(Math.ceil(Date.now() / 3600000) * 3600000);
    return defaultDate === isoDate(new Date()) ? timeStr(n) : '09:00';
  };
  const [title, setTitle] = useState(task ? task.title : '');
  const [note, setNote] = useState(task ? task.note : '');
  const [date, setDate] = useState(task ? task.date : defaultDate);
  const [time, setTime] = useState(initTime());
  const [prio, setPrio] = useState(task ? task.prio : 'mid');
  const [repeat, setRepeat] = useState(task ? task.repeat : 'none');
  const [notify, setNotify] = useState(task ? task.notify : true);
  const [lead, setLead] = useState(task ? task.lead : 0);
  const [err, setErr] = useState(false);
  const [picker, setPicker] = useState(null); // 'date' | 'time'
  const [sure, setSure] = useState(false);

  const dateObj = (() => { const [h, m] = time.split(':').map(Number); const d = parseDate(date); d.setHours(h, m, 0, 0); return d; })();
  const onPick = (kind) => (e, v) => {
    if (Platform.OS === 'android') setPicker(null);
    if (e.type === 'dismissed' || !v) return;
    if (kind === 'date') setDate(isoDate(v)); else setTime(timeStr(v));
  };
  const submit = () => {
    if (!title.trim()) { setErr(true); return; }
    onSave({ title: title.trim(), note: note.trim(), date, time, prio, repeat, notify, lead }, task);
  };
  const repeatHint = repeat === 'daily' ? 'Zadanie wraca każdego dnia od wybranej daty.'
    : repeat === 'weekly' ? `Zadanie wraca co tydzień w: ${WD_LONG[parseDate(date).getDay()].toLowerCase()}.` : '';

  return (
    <SafeAreaView style={s.root} edges={['top', 'left', 'right', 'bottom']}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={s.formHead}>
          <Pressable style={s.arrowPlain} onPress={onCancel} accessibilityLabel="Wróć"><Text style={s.arrowTxt}>‹</Text></Pressable>
          <Text style={s.formTitle}>{task ? 'Edytuj zadanie' : 'Nowe zadanie'}</Text>
        </View>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 16, gap: 16, paddingTop: 12, paddingBottom: 16 }}
          keyboardShouldPersistTaps="handled">
          <View>
            <Text style={s.lbl}>Nazwa zadania</Text>
            <TextInput style={[s.field, s.input]} value={title} onChangeText={(v) => { setTitle(v); setErr(false); }}
              placeholder="np. Kolokwium z Baz Danych" placeholderTextColor={c.muted} maxLength={80} autoFocus={!task} />
            {err && <Text style={s.err}>Wpisz nazwę zadania.</Text>}
          </View>
          <View>
            <Text style={s.lbl}>Dzień</Text>
            {Platform.OS === 'web'
              ? webInput('date', date, (v) => v && setDate(v), c)
              : <Pressable style={s.field} onPress={() => setPicker('date')}><Text style={s.fieldTxt}>{longDate(date)}</Text></Pressable>}
          </View>
          <View>
            <Text style={s.lbl}>Godzina</Text>
            {Platform.OS === 'web'
              ? webInput('time', time, (v) => v && setTime(v), c)
              : <Pressable style={s.field} onPress={() => setPicker('time')}><Text style={s.fieldTxt}>{time}</Text></Pressable>}
          </View>
          {picker && (
            <DateTimePicker value={dateObj} mode={picker} is24Hour display={Platform.OS === 'ios' ? 'spinner' : 'default'}
              onChange={onPick(picker)} themeVariant={c === DARK ? 'dark' : 'light'} />
          )}
          {Platform.OS === 'ios' && picker && (
            <Pressable style={s.pickerDone} onPress={() => setPicker(null)}><Text style={s.todayTxt}>Gotowe</Text></Pressable>
          )}
          <View>
            <Text style={s.lbl}>Priorytet</Text>
            <Seg options={PRIO_OPTS} value={prio} onChange={setPrio} c={c} s={s} />
          </View>
          <View>
            <Text style={s.lbl}>Powtarzaj</Text>
            <Seg options={REPEAT_OPTS} value={repeat} onChange={setRepeat} c={c} s={s} />
            {!!repeatHint && <Text style={s.hint}>{repeatHint}</Text>}
          </View>
          <View>
            <Text style={s.lbl}>Notatka</Text>
            <TextInput style={[s.field, s.input, s.noteInput]} value={note} onChangeText={setNote} multiline
              placeholder="np. sala 2.14, wziąć indeks" placeholderTextColor={c.muted} maxLength={200} textAlignVertical="top" />
          </View>
          <Pressable style={s.toggle} onPress={() => setNotify(!notify)} accessibilityRole="checkbox" accessibilityState={{ checked: notify }}>
            <View style={[s.box, notify && { backgroundColor: c.accent, borderColor: c.accent }]}>
              {notify && <Text style={s.tick}>✓</Text>}
            </View>
            <Text style={s.fieldTxt}>Powiadom o zadaniu</Text>
          </Pressable>
          {notify && (
            <View>
              <Text style={s.lbl}>Kiedy przypomnieć</Text>
              <Seg options={LEAD_OPTS} value={lead} onChange={setLead} c={c} s={s} />
            </View>
          )}
          {task && (
            <Pressable style={{ height: 44, justifyContent: 'center' }} onPress={() => (sure ? onDelete(task) : setSure(true))}>
              <Text style={{ color: c.high, fontWeight: '600', fontSize: 15 }}>
                {sure ? 'Na pewno usunąć? Dotknij ponownie' : task.repeat !== 'none' ? 'Usuń zadanie (wszystkie powtórzenia)' : 'Usuń zadanie'}
              </Text>
            </Pressable>
          )}
        </ScrollView>
        <View style={s.actions}>
          <Pressable style={[s.btn, { flex: 1 }]} onPress={onCancel}><Text style={s.btnTxt}>Anuluj</Text></Pressable>
          <Pressable style={[s.btn, s.btnPri, { flex: 1 }]} onPress={submit}><Text style={[s.btnTxt, { color: c.accentFg }]}>Zapisz</Text></Pressable>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

/* ---------- style ---------- */
function makeStyles(c) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: c.bg },
    header: { paddingHorizontal: 16, paddingTop: 8 },
    topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 30 },
    brand: { fontSize: 13, fontWeight: '700', letterSpacing: 1.2, color: c.muted },
    todayBtn: { borderWidth: 1, borderColor: c.line, backgroundColor: c.surface, borderRadius: 999, paddingVertical: 5, paddingHorizontal: 12 },
    todayTxt: { color: c.fg, fontSize: 13, fontWeight: '500' },
    pickerDone: { alignSelf: 'flex-end', borderWidth: 1, borderColor: c.line, backgroundColor: c.surface, borderRadius: 999, paddingVertical: 8, paddingHorizontal: 16 },
    nav: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 8, marginBottom: 12 },
    arrow: { width: 44, height: 44, borderRadius: 12, borderWidth: 1, borderColor: c.line, backgroundColor: c.surface, alignItems: 'center', justifyContent: 'center' },
    arrowPlain: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    arrowTxt: { fontSize: 26, color: c.fg, marginTop: -3 },
    h1: { fontSize: 26, fontWeight: '700', color: c.fg },
    sub: { fontSize: 13, color: c.muted, marginTop: 2 },
    brandRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    logo: { width: 28, height: 28, borderRadius: 8 },
    week: { flexGrow: 0 },
    wd: { alignItems: 'center', paddingTop: 6, paddingBottom: 7, borderRadius: 12, gap: 2 },
    wdSel: { backgroundColor: c.accent },
    wdName: { fontSize: 11, color: c.muted, letterSpacing: 0.4 },
    wdNum: { fontSize: 17, fontWeight: '600', color: c.fg },
    wdSelTxt: { color: c.accentFg },
    dot: { width: 5, height: 5, borderRadius: 3, backgroundColor: 'transparent' },
    progress: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14, marginBottom: 10 },
    progTxt: { fontSize: 13, color: c.muted },
    bar: { flex: 1, height: 5, borderRadius: 3, backgroundColor: c.line, overflow: 'hidden' },
    barFill: { height: '100%', backgroundColor: c.low },
    chips: { flexDirection: 'row', gap: 8, marginBottom: 10 },
    chip: { borderWidth: 1, borderColor: c.line, backgroundColor: c.surface, borderRadius: 999, paddingVertical: 7, paddingHorizontal: 14 },
    chipTxt: { fontSize: 13, fontWeight: '600', color: c.muted },
    overdue: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, backgroundColor: c.highSoft, borderRadius: 12, paddingVertical: 8, paddingLeft: 14, paddingRight: 8, marginBottom: 10 },
    overdueTxt: { color: c.high, fontWeight: '600', fontSize: 13, flexShrink: 1 },
    overdueBtn: { backgroundColor: c.surface, borderRadius: 999, paddingVertical: 7, paddingHorizontal: 12 },
    overdueBtnTxt: { color: c.fg, fontWeight: '600', fontSize: 13 },
    task: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: c.surface, borderWidth: 1, borderColor: c.line, borderRadius: 14, paddingVertical: 6, paddingLeft: 6, paddingRight: 10 },
    chk: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    box: { width: 24, height: 24, borderRadius: 7, borderWidth: 2, borderColor: c.muted, alignItems: 'center', justifyContent: 'center' },
    tick: { color: '#fff', fontSize: 14, fontWeight: '800', marginTop: -1 },
    taskBody: { flex: 1, paddingVertical: 6, gap: 2 },
    taskName: { fontSize: 15, fontWeight: '600', color: c.fg },
    taskDone: { textDecorationLine: 'line-through', color: c.muted, fontWeight: '500' },
    taskMeta: { fontSize: 13, color: c.muted },
    taskNote: { fontSize: 12, color: c.muted, fontStyle: 'italic' },
    pill: { borderRadius: 999, paddingVertical: 4, paddingHorizontal: 10 },
    pillTxt: { fontSize: 12, fontWeight: '700' },
    empty: { alignItems: 'center', paddingVertical: 48, paddingHorizontal: 16 },
    emptyH: { fontSize: 18, fontWeight: '700', color: c.fg, marginBottom: 4 },
    emptyP: { color: c.muted, textAlign: 'center' },
    dock: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 12 },
    add: { height: 52, borderRadius: 14, backgroundColor: c.accent, alignItems: 'center', justifyContent: 'center' },
    addTxt: { color: c.accentFg, fontSize: 16, fontWeight: '600' },
    formHead: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingTop: 6 },
    formTitle: { fontSize: 20, fontWeight: '700', color: c.fg },
    lbl: { fontSize: 13, fontWeight: '600', color: c.muted, marginBottom: 6 },
    hint: { fontSize: 12, color: c.muted, marginTop: 6 },
    field: { height: 48, borderRadius: 12, borderWidth: 1, borderColor: c.line, backgroundColor: c.surface, paddingHorizontal: 14, justifyContent: 'center' },
    input: { color: c.fg, fontSize: 15 },
    noteInput: { height: 84, paddingTop: 12 },
    fieldTxt: { color: c.fg, fontSize: 15 },
    err: { color: c.high, fontSize: 13, marginTop: 6 },
    seg: { flex: 1, height: 48, borderRadius: 12, borderWidth: 1, borderColor: c.line, backgroundColor: c.surface, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
    segTxt: { fontWeight: '600', color: c.fg, fontSize: 14 },
    toggle: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 44 },
    actions: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 12 },
    btn: { height: 52, borderRadius: 14, borderWidth: 1, borderColor: c.line, backgroundColor: c.surface, alignItems: 'center', justifyContent: 'center' },
    btnPri: { backgroundColor: c.accent, borderColor: c.accent },
    btnTxt: { fontSize: 16, fontWeight: '600', color: c.fg },
  });
}
