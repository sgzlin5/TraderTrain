// vela-ui 的唯一入口：只在这里引裸包名，页面一律从这里取（预打包成 app/vendor/vela-ui/vela-ui.bundle.js）。
// 新增组件时在这里补一行 re-export，然后 `npm run build:ui`。
export { createTheme, ensureUIHost, applyTheme } from '@luxalgo/vela-ui/theme';
export { createButton } from '@luxalgo/vela-ui/button';
export { createCard } from '@luxalgo/vela-ui/card';
export { createBadge } from '@luxalgo/vela-ui/badge';
export { createKbd } from '@luxalgo/vela-ui/kbd';
export { createEmpty } from '@luxalgo/vela-ui/empty';
export { createTabs } from '@luxalgo/vela-ui/tabs';
export { createToggleGroup } from '@luxalgo/vela-ui/toggle-group';
export { createDropdownMenu } from '@luxalgo/vela-ui/dropdown-menu';
export { createTooltip } from '@luxalgo/vela-ui/tooltip';
export { createDrawer } from '@luxalgo/vela-ui/drawer';
export { createFigure } from '@luxalgo/vela-ui/figure';
export { createDataTable } from '@luxalgo/vela-ui/data-table';
export { createNumberInput } from '@luxalgo/vela-ui/number-input';
export { createSelect } from '@luxalgo/vela-ui/select';
export { createSwitch } from '@luxalgo/vela-ui/switch';
export { createDialog } from '@luxalgo/vela-ui/dialog';
export { createToaster, toast } from '@luxalgo/vela-ui/toast';
