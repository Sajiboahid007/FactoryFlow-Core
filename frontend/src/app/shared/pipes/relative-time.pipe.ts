import { Pipe, PipeTransform } from '@angular/core';

@Pipe({
  name: 'relativeTime',
  standalone: true,
})
export class RelativeTimePipe implements PipeTransform {
  transform(iso: string | null | undefined): string {
    if (!iso) return '—';
    const diffS = Math.floor((Date.now() - Date.parse(iso)) / 1000);
    if (Number.isNaN(diffS)) return iso;
    if (diffS < 2) return 'just now';
    if (diffS < 60) return `${diffS}s ago`;
    const mins = Math.floor(diffS / 60);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ago`;
  }
}
