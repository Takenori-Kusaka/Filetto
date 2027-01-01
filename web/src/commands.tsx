// メニューの項目の表と、その描画。コマンド バーのメニューと右クリックのメニューが同じ形を使う
import { Menu, MenuDivider, MenuItem, MenuItemCheckbox, MenuItemRadio, MenuList, MenuPopover, MenuTrigger, ToolbarButton } from '@fluentui/react-components';
import type { PositioningVirtualElement } from '@fluentui/react-components';
import { ChevronDownRegular } from '@fluentui/react-icons';
import type { ReactElement, ReactNode } from 'react';

export interface Command {
  readonly label: string;
  readonly icon?: ReactElement;
  readonly keys?: string;
  /** 無ければ、いまは行えない */
  readonly run?: (() => void) | undefined;
  /** 行えない理由 */
  readonly why?: string;
  readonly checked?: boolean;
  /** 1 つを選ぶのではなく、出し入れする項目 */
  readonly toggle?: boolean;
}
export type Commands = readonly (Command | '-')[];

function Items({ commands }: { commands: Commands }): ReactNode {
  return (
    <MenuList>
      {commands.map((command, index) => {
        if (command === '-') return <MenuDivider key={index} />;
        const { label, icon, keys, run, why, checked, toggle } = command;
        const props = { disabled: run === undefined, onClick: () => run?.(), ...(icon === undefined ? {} : { icon }), ...(keys === undefined ? {} : { secondaryContent: keys }), ...(run === undefined && why !== undefined ? { title: why } : {}) };
        if (checked === undefined) return <MenuItem key={label} {...props}>{label}</MenuItem>;
        return toggle === true ? <MenuItemCheckbox key={label} name="checked" value={label} {...props}>{label}</MenuItemCheckbox> : <MenuItemRadio key={label} name="checked" value={label} {...props}>{label}</MenuItemRadio>;
      })}
    </MenuList>
  );
}

const checkedOf = (commands: Commands): Record<string, string[]> => ({ checked: commands.flatMap((command) => (command !== '-' && command.checked === true ? [command.label] : [])) });

/** 押すとメニューの開くボタン */
export function MenuButton({ label, icon, commands, disabled = false, compact = false, isOn = false }: { label: string; icon: ReactElement; commands: Commands; disabled?: boolean; compact?: boolean; isOn?: boolean }): ReactNode {
  return (
    <Menu checkedValues={checkedOf(commands)}>
      <MenuTrigger disableButtonEnhancement>
        <ToolbarButton appearance={isOn ? 'primary' : 'subtle'} icon={icon} disabled={disabled} aria-label={label} title={label}>
          {!compact && (
            <span className="with-chevron">
              {label}
              <ChevronDownRegular fontSize={12} />
            </span>
          )}
        </ToolbarButton>
      </MenuTrigger>
      <MenuPopover>
        <Items commands={commands} />
      </MenuPopover>
    </Menu>
  );
}

/** 指した場所に開くメニュー */
export function ContextMenu({ at, commands, onClose }: { at: { readonly x: number; readonly y: number }; commands: Commands; onClose: () => void }): ReactNode {
  const target: PositioningVirtualElement = { getBoundingClientRect: () => new DOMRect(at.x, at.y, 0, 0) };
  return (
    <Menu open checkedValues={checkedOf(commands)} positioning={{ target, position: 'below', align: 'start' }} onOpenChange={(_event, data) => { if (!data.open) onClose(); }}>
      <MenuPopover>
        <Items commands={commands} />
      </MenuPopover>
    </Menu>
  );
}
