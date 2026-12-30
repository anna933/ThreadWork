import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

// встроенные alert/confirm в Electron на Windows лишают поля ввода фокуса — см. electron/dialogs.cjs
window.alert = (m) => { window.api.ask('alert', m); };
window.confirm = (m) => window.api.ask('confirm', m);

createRoot(document.getElementById('root')).render(<App />);
