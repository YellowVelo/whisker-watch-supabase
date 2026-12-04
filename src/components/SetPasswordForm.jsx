import { useState } from 'react';
import { Button } from '@/components/ui/button';
import PasswordFields from '@/components/PasswordFields';
import { setNewPassword } from '@/lib/accountSetup';
import { Loader2 } from 'lucide-react';

// The reset page's "enter a new password twice" form (ResetPassword.jsx),
// used under the recovery session the reset link signs in. The length
// check, the call to Supabase and the error wording all live in
// accountSetup.js's setNewPassword() (spec 0090 FR5), so this form only
// checks the two boxes match and shows the result.
export default function SetPasswordForm({ onSuccess, submitLabel = 'Set Password', disabled = false }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (password !== confirm) { setError('Passwords do not match'); return; }
    setSaving(true);
    setError('');
    const result = await setNewPassword(password);
    if ('error' in result) {
      setError(result.error);
      setSaving(false);
      return;
    }
    onSuccess();
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {error && <p className="text-base text-destructive text-center">{error}</p>}
      <PasswordFields password={password} confirm={confirm} onPasswordChange={setPassword} onConfirmChange={setConfirm} />
      <Button type="submit" className="w-full" disabled={saving || disabled}>{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : submitLabel}</Button>
    </form>
  );
}
