import { usePanels } from '../state/panels';
import { DataStreams } from './DataStreams';
import { BrandIcon } from './DevOptions';
import { LayoutMenu } from './LayoutMenu';
import { NewsTicker } from './NewsTicker';
import { SettingsMenu } from './SettingsMenu';
import { ViewMenu } from './ViewMenu';

/** The bar at the top: the name, the headlines, and the menus. Time is in the bar at the bottom (ui/TimeBar.tsx). */
export function TopBar() {
  const ticker = usePanels((s) => s.visible.ticker);
  return (
    <header className="topbar">
      <div className="brand" title="EyesInOrbit">
        <BrandIcon />
        <span className="brand-text">EyesInOrbit</span>
      </div>
      <div className="topbar-mid">{ticker && <NewsTicker />}</div>
      <div className="topbar-end">
        <LayoutMenu />
        <ViewMenu />
        <DataStreams />
        <SettingsMenu />
      </div>
    </header>
  );
}
