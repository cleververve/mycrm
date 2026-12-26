import '@cleververve/charts/style.css';
import '@cleververve/datagrid/style.css';
import './styles.css';

import { startLanguage } from './lib/languages';

// Сначала словарь, потом страницы: тексты в них — и в константах модулей — читаются уже на языке пользователя.
void startLanguage()
  .then(() => import('./pages'))
  .then(({ show }) => show(document.getElementById('root')!));
