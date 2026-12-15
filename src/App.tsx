/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { MunComputerApp } from '../frontend/App';
import { ServicesStoreProvider } from '../frontend/context/ServicesStoreContext';

export default function App() {
  return (
    <ServicesStoreProvider>
      <MunComputerApp />
    </ServicesStoreProvider>
  );
}
