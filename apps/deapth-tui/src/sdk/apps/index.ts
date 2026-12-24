/** Widget-app registration barrel. The reference demo apps (gridTest,
 *  dialogTest, ticker, weather) are not ported — this only wires user
 *  widgets from $DEAPTH_HOME/tui-widgets. */
import { loadUserWidgets, watchUserWidgets } from '../userWidgets.js'

void loadUserWidgets()
watchUserWidgets()
