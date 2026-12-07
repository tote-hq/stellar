'use client';

import styles from './admin.module.css';
import { chainLabel, modeChipText, type ConsoleChain } from '../../lib/admin/operator-desk.ts';

type Place = 'pedidos' | 'console' | 'usdc';

interface ModeChip {
  mode: string;
  reason?: string;
}

const LINKS: { place: Place; href: string; label: string }[] = [
  { place: 'pedidos', href: '/', label: 'Pedidos' },
  { place: 'console', href: '/console', label: 'Consola' },
  { place: 'usdc', href: '/usdc', label: 'Moneda de prueba' },
];

function Chip({ chain, chip }: { chain: ConsoleChain; chip?: ModeChip }) {
  const text = modeChipText(chip ?? { mode: 'off' });
  const [word, ...rest] = text.split(' · ');
  return (
    <span className={styles.modeChip} data-testid={`operator-mode-chip-${chain}`}>
      {chainLabel(chain)}: <strong>{word}</strong>
      {rest.length > 0 ? ` · ${rest.join(' · ')}` : ''}
    </span>
  );
}

/** Espresso bar shared by Pedidos, the console and Moneda de prueba. */
export function AdminHeader({
  current,
  modes,
  loading = false,
}: {
  current: Place;
  modes?: { dia?: ModeChip; coto?: ModeChip };
  /** Console chips stay on Cargando until the first challenges answer. */
  loading?: boolean;
}) {
  const chips = current === 'console';
  return (
    <header className={styles.bar}>
      <p className={styles.brand}>changuito · admin</p>
      <nav aria-label="Portal" style={{ display: 'flex', gap: 4 }}>
        {LINKS.map((link) => (
          <a key={link.place} href={link.href} aria-current={link.place === current ? 'page' : undefined}>
            {link.label}
          </a>
        ))}
      </nav>
      {chips ? (
        <div className={styles.chips}>
          {loading ? (
            <span className={styles.modeChip} data-testid="operator-loading">
              Cargando…
            </span>
          ) : (
            <>
              <Chip chain="coto" chip={modes?.coto} />
              <Chip chain="dia" chip={modes?.dia} />
            </>
          )}
        </div>
      ) : null}
    </header>
  );
}

