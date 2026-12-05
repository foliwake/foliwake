// Whether the window is at phone width (767 px and below), following it as it changes.
import { useEffect, useState } from 'react';

const PHONE = '(max-width: 767px)';

const matches = () => typeof window !== 'undefined' && window.matchMedia(PHONE).matches;

export function usePhone(): boolean {
  const [phone, setPhone] = useState(matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE);
    const onChange = () => setPhone(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return phone;
}
