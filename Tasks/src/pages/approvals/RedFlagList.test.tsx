import { render, screen } from '@testing-library/react';
import { RedFlagList } from './RedFlagList';

describe('red flags on a contract approval (AUT-304)', () => {
  it('shows each red flag with its clause, why and the suggested wording', () => {
    render(
      <RedFlagList
        flags={[{ ruleTitle: 'Payment terms', clause: 'Invoices are payable within 60 days.', page: 3, explanation: '60 days is more than the 45 allowed.', fallback: 'Invoices are payable within 30 days.' }]}
      />
    );
    expect(screen.getByText('Payment terms')).toBeTruthy();
    expect(screen.getByText('page 3')).toBeTruthy();
    expect(screen.getByText('Invoices are payable within 60 days.')).toBeTruthy();
    expect(screen.getByText('60 days is more than the 45 allowed.')).toBeTruthy();
    expect(screen.getByText('Invoices are payable within 30 days.')).toBeTruthy();
  });

  it('says so when the review is no longer kept', () => {
    render(<RedFlagList flags={[]} />);
    expect(screen.getByText(/no longer kept/)).toBeTruthy();
  });
});
